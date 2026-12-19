"""Unified Ingestion Engine Service.

Coordinates all collectors, applies normalization, validation, deduplication,
expiry evaluation, and database persistence with complete failure isolation.
"""

from typing import List, Dict, Any, Optional
from uuid import uuid4
from backend.collectors.base_collector import BaseCollector
from backend.collectors.yc_collector import YCCollector
from backend.collectors.wellfound_collector import WellfoundCollector
from backend.collectors.internshala_collector import InternshalaCollector
from backend.collectors.telegram_collector import TelegramCollector
from backend.collectors.linkedin_collector import LinkedInCollector
from backend.collectors.import_collector import ImportCollector
from backend.collectors.sample_collector import SampleCollector
from backend.collectors.career_page_collector import CareerPageCollector
from backend.collectors.whatsapp_adapter import WhatsAppChannelAdapter
from backend.collectors.feed_collectors import RSSFeedCollector, JSONFeedCollector, UnstopCollector
from backend.collectors.normalizer import normalize_company, normalize_opportunity, normalize_url
from backend.services.deduplication_service import deduplicate_opportunities, is_duplicate, merge_opportunity_records
from backend.services.expiry_service import evaluate_and_update_expiry_in_db
from backend.services.verification_service import evaluate_opportunity_verification
from backend.services.opportunity_service import save_opportunity, get_all_opportunities
from backend.database.sync import sync_db_to_json
from backend.models.opportunity import Opportunity
from backend.utils.config import settings
from backend.utils.logger import get_logger

logger = get_logger("ingestion_service")


def get_default_collectors() -> List[BaseCollector]:
    """Instantiate all supported multi-source opportunity collectors."""
    return [
        YCCollector(),
        WellfoundCollector(),
        InternshalaCollector(),
        TelegramCollector(),
        LinkedInCollector(),
        CareerPageCollector(),
        WhatsAppChannelAdapter(),
        RSSFeedCollector(),
        JSONFeedCollector(),
        UnstopCollector(),
        ImportCollector()
    ]


def run_ingestion_pipeline(
    collectors: Optional[List[BaseCollector]] = None,
    sources: Optional[List[str]] = None,
    allow_sample_fallback: Optional[bool] = None
) -> Dict[str, Any]:
    """Execute the complete opportunity ingestion pipeline across all sources.
    Guarantees that a failure in one source never stops the remaining sources.
    
    Args:
        collectors: Optional explicit list of collector instances.
        sources: Optional list of source name strings to filter active collectors.
        allow_sample_fallback: Fall back to existing database/dataset if 0 collected.
    """
    if allow_sample_fallback is None:
        allow_sample_fallback = settings.ENABLE_SAMPLE_FALLBACK
    if collectors is None:
        all_cols = get_default_collectors()
        if sources:
            source_filters = [s.strip().lower() for s in sources if s.strip()]
            collectors = [
                c for c in all_cols
                if any(sf in c.name.lower() or c.name.lower() in sf or sf.rstrip('s') in c.name.lower() for sf in source_filters)
            ]
        else:
            collectors = all_cols

    sources_attempted: List[str] = []
    sources_successful: List[str] = []
    errors: Dict[str, str] = {}
    skipped: Dict[str, str] = {}
    channel_stats: Dict[str, Any] = {}
    raw_collected: List[Opportunity] = []
    complete_boards: Dict[str, set[str]] = {}

    logger.info(f"Starting unified opportunity ingestion across {len(collectors)} collectors...")

    # 1. Collection Phase with Fault Isolation
    for col in collectors:
        if isinstance(col, WhatsAppChannelAdapter):
            skipped[col.name] = "No authorized WhatsApp update feed is connected; channel links alone do not supply messages."
            continue
        sources_attempted.append(col.name)
        try:
            logger.info(f"Collecting from source '{col.name}'...")
            items = col.collect()
            raw_collected.extend(items)
            if isinstance(col, CareerPageCollector):
                complete_boards.update(col.complete_boards)
                errors.update({f"{col.name}/{name}": error for name, error in col.errors.items()})
                if col.errors and not items:
                    continue
            sources_successful.append(col.name)
            logger.info(f"Source '{col.name}' successfully yielded {len(items)} records.")
            if hasattr(col, "get_channel_stats"):
                stats = col.get_channel_stats()
                if stats:
                    channel_stats.update(stats)
        except Exception as e:
            err_msg = str(e)
            errors[col.name] = err_msg
            logger.warning(f"Error during collection from '{col.name}': {err_msg}. Continuing with remaining collectors.")

    # Fallback to sample collector if zero opportunities collected and database is empty
    existing_opps = get_all_opportunities()
    if not raw_collected and not existing_opps and allow_sample_fallback:
        logger.info("Zero opportunities collected from live sources and database is empty. Using sample collector fallback...")
        sample_col = SampleCollector()
        sources_attempted.append(sample_col.name)
        try:
            items = sample_col.collect()
            raw_collected.extend(items)
            sources_successful.append(sample_col.name)
        except Exception as e:
            errors[sample_col.name] = str(e)

    total_collected_count = len(raw_collected)

    # 2. Normalization & URL/Content Validation Phase
    normalized_opps: List[Opportunity] = []
    from backend.utils.url_validator import validate_application_url

    for raw in raw_collected:
        try:
            norm = normalize_opportunity(raw)
            # Basic validation
            if not norm.title or not norm.company or not norm.apply_url:
                logger.debug(f"Dropped incomplete opportunity: title='{norm.title}', company='{norm.company}'")
                continue

            # Strict URL validation & SSRF protection
            is_valid_url, reason, canon_url = validate_application_url(norm.apply_url)
            if not is_valid_url:
                logger.warning(f"Rejected opportunity '{norm.title}' due to invalid apply URL ({reason})")
                continue

            norm.apply_url = canon_url
            normalized_opps.append(norm)
        except Exception as e:
            logger.debug(f"Normalization error for item: {e}")

    # 3. In-Batch Deduplication Phase
    batch_unique, in_batch_duplicates = deduplicate_opportunities(normalized_opps)

    # 4. Cross-Database Deduplication & Persistence Phase with Verification Tracking
    saved_count = 0
    cross_db_duplicates = 0
    pending_review_count = 0
    verified_count = 0
    published_count = 0
    updated_count = 0

    # Index existing opportunities for fast URL matching
    existing_url_map = {}
    existing_by_source = {}
    existing_by_company = {}

    def index_opportunity(item):
        if item.apply_url:
            existing_url_map[item.apply_url] = item
        if item.source_url:
            existing_by_source[normalize_url(item.source_url)] = item
        company_key = normalize_company(item.company).lower()
        existing_by_company.setdefault(company_key, {})[item.id] = item

    for item in existing_opps:
        index_opportunity(item)

    for opp in batch_unique:
        matched_existing: Optional[Opportunity] = None

        # Check exact apply URL match first
        if opp.apply_url in existing_url_map:
            matched_existing = existing_url_map[opp.apply_url]
        else:
            company_key = normalize_company(opp.company).lower()
            source_candidate = existing_by_source.get(normalize_url(opp.source_url))
            candidates = list(existing_by_company.get(company_key, {}).values())
            if source_candidate is not None:
                candidates.insert(0, source_candidate)
            for ex in candidates:
                is_dup, _ = is_duplicate(opp, ex)
                if is_dup:
                    matched_existing = ex
                    break

        if matched_existing:
            cross_db_duplicates += 1
            # Merge candidate into existing record
            merged = merge_opportunity_records(matched_existing, opp)
            merged.verification_status = matched_existing.verification_status
            merged.approval_status = matched_existing.approval_status
            merged.verification_method = matched_existing.verification_method
            merged.status = matched_existing.status
            board = opp.source_name
            if (
                (board or "").startswith("https://boards-api.greenhouse.io/")
                and matched_existing.apply_url == opp.apply_url
                and matched_existing.source_name in (None, board)
            ):
                merged.source_name = board
                merged.description = opp.description
                merged.skills = opp.skills
                merged.location = opp.location
                merged.deadline = opp.deadline
                merged.remote = opp.remote
                merged.posted_date = opp.posted_date
                merged.title = opp.title
                merged.company = opp.company
                if (
                    matched_existing.status in ("closed", "expired")
                    and matched_existing.source_name == board
                    and matched_existing.approval_status == "approved"
                ):
                    merged.status = "active"
                if (
                    matched_existing.verification_status == "UNVERIFIED"
                    and matched_existing.approval_status != "rejected"
                ):
                    final_status, _, _, _ = evaluate_opportunity_verification(opp)
                    merged.verification_status = final_status
                    merged.approval_status = "approved" if final_status == "VERIFIED" else "pending"
                    if final_status == "VERIFIED":
                        merged.verification_method = "OFFICIAL_COMPANY_SOURCE"
            # Changed content must pass the gate again; a previous VERIFIED label
            # is not evidence that today's title, details and deadline are valid.
            import json
            final_status, _, checks, failures = evaluate_opportunity_verification(merged)
            merged.verification_status = final_status
            merged.verification_checks = json.dumps(checks)
            if final_status != "VERIFIED":
                merged.approval_status = "rejected" if matched_existing.approval_status == "rejected" else "pending"
                merged.verification_notes = "; ".join(failures)
            if merged.model_dump() != matched_existing.model_dump():
                saved = save_opportunity(merged)
                index_opportunity(saved)
                updated_count += 1
        else:
            # Conservative Verification Gate: route through real verification gate
            import json
            final_status, verif_level, checks, failure_reasons = evaluate_opportunity_verification(opp)
            opp.verification_status = final_status
            opp.verification_checks = json.dumps(checks)
            if final_status == "VERIFIED":
                opp.status = "active"
                opp.approval_status = "approved"
                if not opp.verification_method:
                    opp.verification_method = "REAL_TIME_VERIFICATION_GATE"
            else:
                opp.approval_status = "pending"
                if failure_reasons and not opp.verification_notes:
                    opp.verification_notes = f"Validation notices: {'; '.join(failure_reasons[:3])}"

            saved = save_opportunity(opp)
            index_opportunity(saved)
            saved_count += 1
            if (opp.verification_status or "").upper() == "VERIFIED":
                verified_count += 1
                if opp.status in ("active", "open"):
                    published_count += 1
            else:
                pending_review_count += 1

    total_duplicates_removed = in_batch_duplicates + cross_db_duplicates

    # Close listings removed from a complete official board inventory.
    closed_count = 0
    if complete_boards:
        from backend.database.db import SessionLocal, OpportunityDB
        with SessionLocal() as session:
            for board, urls in complete_boards.items():
                live_urls = {normalize_url(url) for url in urls}
                rows = session.query(OpportunityDB).filter(
                    OpportunityDB.source_name == board,
                    OpportunityDB.status.in_(("active", "open")),
                ).all()
                for row in rows:
                    if normalize_url(row.apply_url) not in live_urls:
                        row.status = "closed"
                        closed_count += 1
            session.commit()

    # 5. Expiry Check Phase
    expiry_report = evaluate_and_update_expiry_in_db()
    expired_count = expiry_report.get("newly_expired", 0)

    # 6. Synchronize Database to data/jobs.json
    if saved_count or updated_count or closed_count:
        try:
            sync_db_to_json()
        except Exception as e:
            logger.warning(f"Error synchronizing database to jobs.json: {e}")

    # Record errors to SourceRegistryDB and Audit Logs
    try:
        from backend.database.db import SessionLocal, SourceRegistryDB, AuditLogDB
        db_session = SessionLocal()
        try:
            for src_name, err in errors.items():
                src_row = db_session.query(SourceRegistryDB).filter(
                    (SourceRegistryDB.name.ilike(f"%{src_name}%")) |
                    (SourceRegistryDB.id.ilike(f"%{src_name}%"))
                ).first()
                if src_row:
                    src_row.last_error = err
                # Log audit entry
                db_session.add(AuditLogDB(
                    id=f"audit_err_{uuid4().hex}",
                    event_type="INGESTION_ERROR",
                    actor="system_ingestion",
                    target=src_name,
                    details=err
                ))
            db_session.commit()
        finally:
            db_session.close()
    except Exception as db_err:
        logger.debug(f"Notice updating source error logs: {db_err}")

    # Standardized 9-metric report required by system specifications
    total_found = total_collected_count
    total_parsed = len(normalized_opps)
    total_rejected = total_found - total_parsed

    report = {
        "found": total_found,
        "parsed": total_parsed,
        "rejected": total_rejected,
        "duplicates": total_duplicates_removed,
        "expired": expired_count,
        "closed": closed_count,
        "updated": updated_count,
        "pending": pending_review_count,
        "pending_review": pending_review_count,
        "verified": verified_count,
        "published": published_count,
        "errors": errors,
        "sources_skipped": skipped,
        # Additional metadata for backward compatibility
        "sources_attempted": sources_attempted,
        "sources_successful": sources_successful,
        "collected": total_collected_count,
        "duplicates_removed": total_duplicates_removed,
        "saved": saved_count,
        "new_added": saved_count,
        "channel_stats": channel_stats
    }

    logger.info(f"Ingestion completed: {report}")
    return report

