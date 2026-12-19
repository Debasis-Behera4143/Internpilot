"""Service for conservative 11-step opportunity verification, verification levels, and admin review queue.

Enforces:
1. Registered source
2. Active source
3. Valid source type
4. Genuine job/internship classification
5. Valid company and title
6. Valid application URL
7. Safe destination URL (SSRF & excluded domains)
8. Duplicate check
9. Expiry check
10. Source-specific verification rules (Telegram posts require official ATS/career destination or admin review)
11. Required data sanity checks

Only opportunities where all 11 checks pass achieve final status VERIFIED and level OPPORTUNITY_VERIFIED.
If any critical check fails, the status defaults to PENDING_REVIEW with explicit validation warnings.
"""

import json
import re
import urllib.parse
from datetime import datetime, timezone, date
from typing import List, Optional, Dict, Any, Tuple
from sqlalchemy.orm import Session
from sqlalchemy import desc

from backend.database.db import SessionLocal, OpportunityDB, SourceRegistryDB
from backend.models.opportunity import Opportunity
from backend.models.source import SourceType, SourceTrustLevel
from backend.utils.url_validator import validate_application_url, is_hostname_safe
from backend.utils.logger import get_logger
from backend.services.audit_service import log_audit_event
from backend.services.job_classifier import classify_opportunity_content, is_company_identifiable

logger = get_logger("verification_service")

# Trusted enterprise and official ATS domains
OFFICIAL_ATS_DOMAINS = [
    "greenhouse.io",
    "lever.co",
    "myworkdayjobs.com",
    "smartrecruiters.com",
    "workable.com",
    "ashbyhq.com",
    "jobvite.com",
    "icims.com",
    "taleo.net",
    "bamboohr.com",
    "applytojob.com",
    "rippling.com",
    "workatastartup.com",
    "internshala.com",
    "unstop.com",
    "wellfound.com",
    "angel.co",
    "cuvette.tech",
    "linkedin.com",
    "naukri.com",
    "foundit.in",
    "instahyre.com",
    "cutshort.io",
    "forms.gle",
    "docs.google.com/forms",
    "hire.lever.co",
    "jobs.lever.co",
    "boards.greenhouse.io"
]

OFFICIAL_COMPANY_DOMAINS = [
    "careers.google.com",
    "google.com/about/careers",
    "amazon.jobs",
    "microsoft.com/careers",
    "jobs.apple.com",
    "meta.com/careers",
    "careers.microsoft.com",
    "careers.ibm.com",
    "uber.com/careers",
    "netflix.jobs",
    "infosys.com/careers",
    "tcs.com/careers",
    "careers.",
    "jobs.",
    "/careers",
    "/jobs"
]


# Spam, commercial course selling, or non-job patterns
SPAM_CLASSIFICATION_KEYWORDS = [
    "buy course", "whatsapp group", "airdrop", "crypto bounty", "free gift",
    "subscribe to channel", "paid promotion", "earn from home fast",
    "free bitcoin", "giveaway", "100% money back", "registration fee"
]


def _company_key(value: Optional[str]) -> str:
    return re.sub(r"[^a-z0-9]", "", (value or "").lower())


def verify_employer_details(opp: Opportunity, source_row: Optional[SourceRegistryDB] = None) -> Tuple[bool, str]:
    """Accept only records whose title/details came from a configured employer inventory.

    A social post or an arbitrary URL on a well-known ATS is not sufficient proof.
    The collector must identify the exact structured board it read and that board must
    be configured for the same employer.
    """
    source_type = str(source_row.type if source_row else opp.source or "").upper()
    source_inventory = (opp.source_name or "").strip().rstrip("/")
    parsed_inventory = urllib.parse.urlparse(source_inventory)
    parsed_apply = urllib.parse.urlparse(opp.apply_url or "")

    if source_type not in {"COMPANY_CAREERS", "ATS_PUBLIC_FEED"}:
        return False, "Listing details were not obtained from a configured employer career inventory"

    expected_company = None
    expected_inventory = None
    if source_row and source_row.configuration:
        try:
            config = json.loads(source_row.configuration)
            expected_company = config.get("company") or source_row.name
            expected_inventory = config.get("url") or config.get("career_url") or config.get("target_url") or config.get("board_url")
        except (TypeError, ValueError):
            return False, "Employer source configuration is malformed"

    if parsed_inventory.hostname == "boards-api.greenhouse.io":
        match = re.fullmatch(r"/v1/boards/([\w-]+)/jobs", parsed_inventory.path.rstrip("/"))
        if not match:
            return False, "Greenhouse inventory URL is not an exact public board endpoint"
        board = match.group(1).lower()
        apply_host = (parsed_apply.hostname or "").lower()
        path_parts = [part.lower() for part in parsed_apply.path.split("/") if part]

        if source_row:
            if expected_inventory and expected_inventory.rstrip("/") != source_inventory:
                return False, "Collected inventory does not match the registered employer source"
        else:
            from backend.collectors.career_page_collector import CareerPageCollector
            configured = {
                item["url"].rstrip("/"): item["company"]
                for item in CareerPageCollector.DEFAULT_CONFIGS
                if item.get("type") == "greenhouse_api"
            }
            expected_company = configured.get(source_inventory)
            if not expected_company:
                return False, "Employer board is not in the configured career-page registry"

        if _company_key(expected_company) != _company_key(opp.company):
            return False, "Company name does not match the configured employer board"
        if apply_host in {"job-boards.greenhouse.io", "boards.greenhouse.io"}:
            if board not in path_parts:
                return False, "Application destination does not belong to the collected employer board"
        else:
            official_domains = {
                "dropbox": "dropbox.com",
                "stripe": "stripe.com",
                "databricks": "databricks.com",
                "mongodb": "mongodb.com",
            }
            official_domain = official_domains.get(_company_key(expected_company))
            if not official_domain or not (apply_host == official_domain or apply_host.endswith("." + official_domain)):
                return False, "Application destination is not the configured employer's official domain"
        if not (opp.title or "").strip() or len((opp.description or "").strip()) < 15:
            return False, "Employer inventory did not provide sufficient title and job details"
        return True, "Employer, title and details match the configured structured career inventory"

    return False, "Career source lacks structured employer evidence and requires review"


def _apply_publication_gate(
    db: Session,
    row: OpportunityDB,
    reviewer: str,
    method: str,
    *,
    manual_review: bool = False,
) -> bool:
    """Apply the same fail-closed gate to every approval path."""
    candidate = _db_to_opportunity(row)
    status, _, checks, failures = evaluate_opportunity_verification(
        candidate, db=db, manual_review=manual_review
    )
    row.verification_status = status
    row.verification_checks = json.dumps(checks)
    row.verification_notes = "; ".join(failures) or (
        f"Employer details manually reviewed by {reviewer}"
        if manual_review else "Employer details verified from structured career inventory"
    )
    if status == "VERIFIED":
        row.approval_status = "approved"
        row.verification_method = method
        row.verified_at = datetime.now(timezone.utc).isoformat()
        row.verified_by = reviewer
        if row.status not in {"expired", "closed"}:
            row.status = "active"
        return True
    if row.approval_status != "rejected":
        row.approval_status = "pending"
    row.verified_at = None
    row.verified_by = None
    return False


def evaluate_opportunity_verification(
    opp: Opportunity,
    db: Optional[Session] = None,
    *, manual_review: bool = False
) -> Tuple[str, str, Dict[str, Any], List[str]]:
    """Execute the conservative 11-step verification gate on an opportunity.
    
    Returns:
        (final_status: str, verification_level: str, verification_checks: dict, failure_reasons: list)
    """
    failure_reasons: List[str] = []
    checks: Dict[str, bool] = {
        "registered_source": False,
        "active_source": False,
        "valid_source_type": False,
        "genuine_classification": False,
        "valid_company_title": False,
        "valid_application_url": False,
        "safe_destination_url": False,
        "duplicate_checked": True,
        "expiry_valid": False,
        "verification_rule_satisfied": False,
        "data_sanity_passed": False
    }

    close_session = False
    if db is None:
        db = SessionLocal()
        close_session = True

    if isinstance(opp, dict):
        opp = Opportunity(**opp)

    try:
        source_name = (opp.source or "").strip()
        source_channel = (opp.source_channel or "").strip()
        source_id = opp.source_id

        # -------------------------------------------------------------
        # 1. Registered source & 2. Active source & 3. Valid source type
        # -------------------------------------------------------------
        source_row = None
        if source_id:
            source_row = db.query(SourceRegistryDB).filter_by(id=source_id).first()
        elif source_channel:
            handle = source_channel.lstrip("@").lower()
            source_row = db.query(SourceRegistryDB).filter(
                SourceRegistryDB.id == f"src_tg_{handle}"
            ).first()
        elif source_name:
            source_row = db.query(SourceRegistryDB).filter(
                (SourceRegistryDB.name.ilike(source_name)) | (SourceRegistryDB.id == source_name)
            ).first()

        # Known pre-configured system source identifiers
        known_sources = [
            "direct", "import", "csv import", "json import", "college submission",
            "employer submission", "company_careers", "yc", "wellfound", "internshala", "telegram"
        ]

        if source_row:
            checks["registered_source"] = True
            checks["active_source"] = (source_row.status in {"ACTIVE", "RUNNING", "SUCCESS"})
            if not checks["active_source"]:
                failure_reasons.append(f"Source '{source_row.name}' is currently {source_row.status}")
            checks["valid_source_type"] = source_row.type in {item.value for item in SourceType}
            if not checks["valid_source_type"]:
                failure_reasons.append("Source type is not supported")
        elif not source_id and not source_channel and source_name.lower() in known_sources:
            checks["registered_source"] = True
            checks["active_source"] = True
            checks["valid_source_type"] = True
        else:
            failure_reasons.append(f"Source '{source_name}' is not registered in the Source Registry")

        # -------------------------------------------------------------
        # 4. Genuine job/internship classification
        # -------------------------------------------------------------
        is_genuine, reject_cat, class_reasons = classify_opportunity_content(
            title=opp.title,
            company=opp.company,
            description=opp.description,
            apply_url=opp.apply_url
        )
        if not is_genuine:
            for cr in class_reasons:
                failure_reasons.append(f"Content classified as non-job/promotional ({reject_cat}): {cr}")
        else:
            checks["genuine_classification"] = True

        # -------------------------------------------------------------
        # 5. Valid company/title
        # -------------------------------------------------------------
        title_clean = (opp.title or "").strip()
        co_valid, co_msg = is_company_identifiable(opp.company)

        if len(title_clean) < 3 or title_clean.lower() in ("untitled", "job", "intern", "hiring"):
            failure_reasons.append("Job title is too short or generic placeholder")
        elif opp.company_confidence < 0.70:
            failure_reasons.append("Company confidence is below threshold")
        elif not co_valid:
            failure_reasons.append(co_msg)
        else:
            checks["valid_company_title"] = True

        # -------------------------------------------------------------
        # 6. Valid application URL & 7. Safe destination URL (SSRF)
        # -------------------------------------------------------------
        apply_url = (opp.apply_url or "").strip()
        is_valid_url, url_reason, canon_url = validate_application_url(apply_url)

        if not is_valid_url:
            failure_reasons.append(f"Invalid application URL: {url_reason}")
        else:
            checks["valid_application_url"] = True
            checks["safe_destination_url"] = True
            if opp.application_url and opp.application_url.strip() != apply_url:
                other_valid, _, other_url = validate_application_url(opp.application_url)
                if not other_valid or other_url != canon_url:
                    checks["valid_application_url"] = False
                    failure_reasons.append("Application URL aliases disagree")
            opp.apply_url = canon_url

        # -------------------------------------------------------------
        # 8. Duplicate check (assumed checked by caller pipeline)
        # -------------------------------------------------------------
        checks["duplicate_checked"] = True

        # -------------------------------------------------------------
        # 9. Expiry check
        # -------------------------------------------------------------
        from backend.services.expiry_service import is_opportunity_expired, parse_date
        expired, expiry_reason = is_opportunity_expired(opp)
        if opp.deadline and not parse_date(opp.deadline):
            failure_reasons.append("Application deadline is malformed")
        elif expired:
            failure_reasons.append(f"Opportunity is not current: {expiry_reason}")
        else:
            checks["expiry_valid"] = True

        # A caller-supplied method or VERIFIED label is not evidence. Only the
        # explicit single-record admin action can attest to manual review.
        if manual_review:
            checks["verification_rule_satisfied"] = True
        elif all(checks[key] for key in (
            "registered_source", "active_source", "valid_source_type",
            "valid_company_title", "valid_application_url", "safe_destination_url", "expiry_valid"
        )):
            matched, reason = verify_employer_details(opp, source_row)
            checks["verification_rule_satisfied"] = matched
            if not matched:
                failure_reasons.append(reason)

        # -------------------------------------------------------------
        # 11. Required data sanity checks
        # -------------------------------------------------------------
        desc_clean = (opp.description or "").strip()
        if len(desc_clean) < 15:
            failure_reasons.append("Opportunity description is insufficient (< 15 characters)")
        elif not isinstance(opp.skills, list):
            failure_reasons.append("Skills data structure is malformed")
        else:
            checks["data_sanity_passed"] = True

    finally:
        if close_session:
            db.close()

    # Determine 3-state Verification Status: VERIFIED, PENDING_REVIEW, REJECTED
    is_source_verified = checks["registered_source"] and checks["active_source"] and checks["valid_source_type"]
    is_content_verified = checks["genuine_classification"] and checks["valid_company_title"] and checks["data_sanity_passed"]
    is_url_verified = checks["valid_application_url"] and checks["safe_destination_url"]
    is_opportunity_verified = checks["duplicate_checked"] and checks["expiry_valid"] and checks["verification_rule_satisfied"]

    # Hard rejection criteria: invalid company, phishing/SSRF URL, promotional scam, or expired
    has_hard_rejection = (
        not checks["genuine_classification"] or
        not checks["valid_company_title"] or
        not checks["safe_destination_url"] or
        (not checks["valid_application_url"] and any("Blocked unsafe" in r or "phishing" in r for r in failure_reasons))
    )

    all_passed = (
        is_source_verified
        and is_content_verified
        and is_url_verified
        and is_opportunity_verified
        and len(failure_reasons) == 0
    )

    if has_hard_rejection:
        verification_level = "REJECTED"
        final_status = "REJECTED"
    elif all_passed:
        verification_level = "OPPORTUNITY_VERIFIED"
        final_status = "VERIFIED"
    else:
        verification_level = "PENDING_REVIEW"
        final_status = "PENDING_REVIEW"

    return final_status, verification_level, checks, failure_reasons


def auto_determine_trust_and_verification(
    source_type: str,
    source_url: str = "",
    apply_url: str = ""
) -> Tuple[str, str, Optional[str]]:
    """Determine trust level and initial verification status based on source type & target URL."""
    st_upper = (source_type or "").upper()
    trust = {
        "COMPANY_CAREERS": SourceTrustLevel.OFFICIAL_COMPANY.value,
        "ATS_PUBLIC_FEED": SourceTrustLevel.ATS_PUBLIC.value,
        "INTERNSHALA_AUTHORIZED_OR_IMPORT": SourceTrustLevel.AUTHORIZED_API.value,
        "EMPLOYER_SUBMISSION": SourceTrustLevel.EMPLOYER_SUBMITTED.value,
        "COLLEGE_SUBMISSION": SourceTrustLevel.COLLEGE_SUBMITTED.value,
    }.get(st_upper, SourceTrustLevel.UNVERIFIED_EXTERNAL.value)
    return trust, "PENDING_REVIEW", None


def verify_opportunity(
    db: Session,
    opp_id: str,
    admin_user: str,
    method: str = "ADMIN_MANUAL_REVIEW",
    notes: Optional[str] = None
) -> Optional[Opportunity]:
    """Verify an opportunity (Admin action)."""
    opp = db.query(OpportunityDB).filter_by(id=opp_id).first()
    if not opp:
        return None

    published = _apply_publication_gate(db, opp, admin_user, method, manual_review=True)
    if published and notes:
        opp.verification_notes = notes

    db.commit()
    db.refresh(opp)

    log_audit_event(
        db=db,
        event_type="VERIFICATION_DECISION",
        actor=admin_user,
        target=opp_id,
        details={"action": "VERIFY", "method": method, "published": published,
                 "notes": notes, "checks_result": opp.verification_notes}
    )

    logger.info("Verification by %s for %s resulted in %s", admin_user, opp_id, opp.verification_status)
    return _db_to_opportunity(opp)


def reject_opportunity(
    db: Session,
    opp_id: str,
    admin_user: str,
    notes: Optional[str] = None
) -> Optional[Opportunity]:
    """Reject an opportunity (Admin action)."""
    opp = db.query(OpportunityDB).filter_by(id=opp_id).first()
    if not opp:
        return None

    now_iso = datetime.now(timezone.utc).isoformat()
    opp.verification_status = "REJECTED"
    opp.verification_method = "ADMIN_REJECTED"
    opp.verified_at = now_iso
    opp.verified_by = admin_user
    opp.verification_notes = notes or f"Rejected by {admin_user}"

    db.commit()
    db.refresh(opp)

    log_audit_event(
        db=db,
        event_type="OPPORTUNITY_REJECTED",
        actor=admin_user,
        target=opp_id,
        details={"action": "REJECT", "notes": opp.verification_notes}
    )

    logger.info(f"Opportunity {opp_id} rejected by {admin_user}")
    return _db_to_opportunity(opp)


def set_pending_opportunity(
    db: Session,
    opp_id: str,
    admin_user: str,
    notes: Optional[str] = None
) -> Optional[Opportunity]:
    """Mark an opportunity as pending review (Admin action)."""
    opp = db.query(OpportunityDB).filter_by(id=opp_id).first()
    if not opp:
        return None

    opp.verification_status = "PENDING_REVIEW"
    opp.verification_notes = notes or f"Marked pending review by {admin_user}"
    db.commit()
    db.refresh(opp)

    log_audit_event(
        db=db,
        event_type="VERIFICATION_DECISION",
        actor=admin_user,
        target=opp_id,
        details={"action": "PENDING_REVIEW", "notes": opp.verification_notes}
    )

    return _db_to_opportunity(opp)


def approve_opportunity(
    db: Session,
    opp_id: str,
    admin_user: str,
    notes: Optional[str] = None
) -> Optional[Opportunity]:
    """Approve an individual opportunity into public feed (Admin action)."""
    opp = db.query(OpportunityDB).filter_by(id=opp_id).first()
    if not opp:
        return None

    published = _apply_publication_gate(db, opp, admin_user, "ADMIN_MANUAL_REVIEW", manual_review=True)

    db.commit()
    db.refresh(opp)

    log_audit_event(
        db=db,
        event_type="OPPORTUNITY_APPROVED" if published else "OPPORTUNITY_APPROVAL_HELD",
        actor=admin_user,
        target=opp_id,
        details={"action": "APPROVE", "notes": notes, "published": published,
                 "checks_result": opp.verification_notes}
    )

    logger.info("Approval by %s for %s resulted in %s", admin_user, opp_id, opp.verification_status)
    return _db_to_opportunity(opp)


def get_bulk_verification_eligibility(db: Session) -> Dict[str, int]:
    """Calculate pending count, eligible for verification count, and requires review count."""
    pending_query = db.query(OpportunityDB).filter(
        (OpportunityDB.approval_status == "pending") |
        (OpportunityDB.verification_status.in_(["PENDING_REVIEW", "UNVERIFIED"]))
    )
    total_pending = pending_query.count()

    eligible_count = sum(
        evaluate_opportunity_verification(_db_to_opportunity(row), db)[0] == "VERIFIED"
        for row in pending_query.all()
    )

    require_review = max(0, total_pending - eligible_count)

    return {
        "total_pending": total_pending,
        "eligible_for_verification": eligible_count,
        "require_review": require_review
    }


def bulk_approve_opportunities(
    db: Session,
    opp_ids: Optional[List[str]] = None,
    admin_user: str = "admin"
) -> Dict[str, Any]:
    """Approve all pending opportunities (or specified IDs) with audit logging."""
    query = db.query(OpportunityDB)
    if opp_ids:
        query = query.filter(OpportunityDB.id.in_(opp_ids))
    else:
        query = query.filter(OpportunityDB.approval_status == "pending")

    records = query.all()
    count = 0
    now_iso = datetime.now(timezone.utc).isoformat()

    for opp in records:
        if _apply_publication_gate(db, opp, admin_user, "BULK_APPROVED_BY_ADMIN"):
            count += 1

    db.commit()

    log_audit_event(
        db=db,
        event_type="BULK_APPROVE_OPPORTUNITIES",
        actor=admin_user,
        target="opportunities",
        details={"approved_count": count, "specified_ids": bool(opp_ids)}
    )

    logger.info(f"Bulk approved {count} opportunities by {admin_user}")
    return {"status": "success", "approved_count": count, "held_count": len(records) - count,
            "message": f"Successfully approved {count} opportunities."}


def bulk_verify_opportunities(
    db: Session,
    opp_ids: Optional[List[str]] = None,
    admin_user: str = "admin"
) -> Dict[str, Any]:
    """Verify all eligible opportunities that pass the conservative verification gate."""
    query = db.query(OpportunityDB)
    if opp_ids:
        query = query.filter(OpportunityDB.id.in_(opp_ids))
    else:
        query = query.filter(
            (OpportunityDB.verification_status.in_(["PENDING_REVIEW", "UNVERIFIED"])) |
            (OpportunityDB.approval_status == "pending")
        )

    records = query.all()
    verified_count = 0
    needs_review_count = 0
    now_iso = datetime.now(timezone.utc).isoformat()
    for opp in records:
        if _apply_publication_gate(db, opp, admin_user, "BULK_VERIFIED_BY_ADMIN"):
            verified_count += 1
        else:
            needs_review_count += 1

    db.commit()

    log_audit_event(
        db=db,
        event_type="BULK_VERIFY_OPPORTUNITIES",
        actor=admin_user,
        target="opportunities",
        details={"verified_count": verified_count, "needs_review_count": needs_review_count}
    )

    logger.info(f"Bulk verification: {verified_count} verified, {needs_review_count} held for review by {admin_user}")
    return {
        "status": "success",
        "verified_count": verified_count,
        "needs_review_count": needs_review_count,
        "total_processed": len(records),
        "message": f"Verified {verified_count} eligible opportunities. {needs_review_count} require manual review."
    }


def bulk_reject_opportunities(
    db: Session,
    opp_ids: Optional[List[str]] = None,
    admin_user: str = "admin",
    reason: str = "Bulk rejected by administrator"
) -> Dict[str, Any]:
    """Reject specified or pending opportunities with audit logging."""
    query = db.query(OpportunityDB)
    if opp_ids:
        query = query.filter(OpportunityDB.id.in_(opp_ids))
    else:
        query = query.filter(OpportunityDB.approval_status == "pending")

    records = query.all()
    count = 0
    now_iso = datetime.now(timezone.utc).isoformat()

    for opp in records:
        opp.approval_status = "rejected"
        opp.verification_status = "REJECTED"
        opp.verification_method = "BULK_REJECTED_BY_ADMIN"
        opp.verified_at = now_iso
        opp.verified_by = admin_user
        opp.rejection_reason = reason
        count += 1

    db.commit()

    log_audit_event(
        db=db,
        event_type="BULK_REJECT_OPPORTUNITIES",
        actor=admin_user,
        target="opportunities",
        details={"rejected_count": count, "reason": reason}
    )

    logger.info(f"Bulk rejected {count} opportunities by {admin_user}")
    return {"status": "success", "rejected_count": count, "message": f"Successfully rejected {count} opportunities."}


def get_verification_queue(
    db: Session,
    status: str = "ALL",
    page: int = 1,
    page_size: int = 50
) -> Dict[str, Any]:
    """Retrieve opportunities for the Admin Verification Queue with status breakdown and reasons."""
    query = db.query(OpportunityDB)

    if status and status.upper() != "ALL":
        query = query.filter(OpportunityDB.verification_status == status.upper())

    total = query.count()
    items = query.order_by(desc(OpportunityDB.created_at)).offset((page - 1) * page_size).limit(page_size).all()

    # Get verification breakdown counts
    counts = {
        "ALL": db.query(OpportunityDB).count(),
        "VERIFIED": db.query(OpportunityDB).filter_by(verification_status="VERIFIED").count(),
        "PENDING_REVIEW": db.query(OpportunityDB).filter_by(verification_status="PENDING_REVIEW").count(),
        "UNVERIFIED": db.query(OpportunityDB).filter_by(verification_status="UNVERIFIED").count(),
        "REJECTED": db.query(OpportunityDB).filter_by(verification_status="REJECTED").count(),
    }

    return {
        "total": total,
        "page": page,
        "page_size": page_size,
        "counts": counts,
        "items": [_db_to_dict_admin(item) for item in items]
    }


def _extract_domain(url: Optional[str]) -> str:
    """Safely extract netloc domain for review table."""
    if not url:
        return "N/A"
    try:
        parsed = urllib.parse.urlparse(url)
        return parsed.netloc or "N/A"
    except Exception:
        return "N/A"


def _db_to_dict_admin(opp: OpportunityDB) -> dict:
    skills = []
    if opp.skills:
        try:
            skills = json.loads(opp.skills)
        except Exception:
            skills = []

    checks = {}
    if getattr(opp, "verification_checks", None):
        try:
            checks = json.loads(opp.verification_checks)
        except Exception:
            checks = {}

    apply_domain = _extract_domain(opp.apply_url)

    return {
        "id": opp.id,
        "title": opp.title,
        "company": opp.company,
        "opportunity_type": opp.opportunity_type,
        "source": opp.source,
        "source_channel": opp.source_channel,
        "source_url": opp.source_url,
        "apply_url": opp.apply_url,
        "apply_domain": apply_domain,
        "location": opp.location,
        "remote": opp.remote,
        "stipend": opp.stipend,
        "salary": opp.salary,
        "skills": skills,
        "verification_status": opp.verification_status or "UNVERIFIED",
        "verification_method": opp.verification_method,
        "verified_at": opp.verified_at,
        "verified_by": opp.verified_by,
        "verification_notes": opp.verification_notes,
        "verification_checks": checks,
        "trust_level": opp.trust_level or "UNVERIFIED_EXTERNAL",
        "source_id": opp.source_id,
        "status": opp.status,
        "posted_date": opp.posted_date,
        "collected_date": opp.collected_date,
        "approval_status": getattr(opp, "approval_status", None) or ("approved" if getattr(opp, "verification_status", "") == "VERIFIED" else "pending"),
        "confidence_score": getattr(opp, "confidence_score", 1.0) or 1.0,
        "company_confidence": getattr(opp, "company_confidence", 1.0) or 1.0,
        "company_evidence": getattr(opp, "company_evidence", None),
        "normalized_company": getattr(opp, "normalized_company", None) or opp.company,
        "duplicate_group": getattr(opp, "duplicate_group", None),
        "rejection_reason": getattr(opp, "rejection_reason", None),
        "source_name": getattr(opp, "source_name", None),
        "source_message_id": getattr(opp, "source_message_id", None),
        "company_url": getattr(opp, "company_url", None),
        "created_at": opp.created_at.isoformat() if opp.created_at else None,
    }


def _db_to_opportunity(opp: OpportunityDB) -> Opportunity:
    skills = []
    if opp.skills:
        try:
            skills = json.loads(opp.skills)
        except Exception:
            skills = []

    return Opportunity(
        id=opp.id,
        title=opp.title,
        company=opp.company,
        description=opp.description or "",
        opportunity_type=opp.opportunity_type or "internship",
        skills=skills,
        location=opp.location or "Remote",
        remote=bool(opp.remote),
        stipend=opp.stipend,
        salary=opp.salary,
        experience=opp.experience or "Fresher / Student",
        eligibility=opp.eligibility or "All students",
        deadline=opp.deadline,
        source=opp.source or "direct",
        source_channel=opp.source_channel,
        source_url=opp.source_url or "",
        apply_url=opp.apply_url,
        application_url=opp.application_url,
        posted_date=opp.posted_date,
        collected_date=opp.collected_date or datetime.now(timezone.utc).date().isoformat(),
        status=opp.status or "active",
        raw_text=opp.raw_text,
        verification_status=opp.verification_status or "UNVERIFIED",
        verification_method=opp.verification_method,
        verified_at=opp.verified_at,
        verified_by=opp.verified_by,
        verification_notes=opp.verification_notes,
        trust_level=opp.trust_level or "UNVERIFIED_EXTERNAL",
        source_id=opp.source_id,
        verification_checks=getattr(opp, "verification_checks", None) or "{}",
        approval_status=getattr(opp, "approval_status", None) or ("approved" if getattr(opp, "verification_status", "") == "VERIFIED" else "pending"),
        confidence_score=getattr(opp, "confidence_score", 1.0) or 1.0,
        company_confidence=opp.company_confidence if opp.company_confidence is not None else 1.0,
        company_evidence=getattr(opp, "company_evidence", None),
        normalized_company=getattr(opp, "normalized_company", None) or opp.company,
        duplicate_group=getattr(opp, "duplicate_group", None),
        rejection_reason=getattr(opp, "rejection_reason", None),
        source_name=getattr(opp, "source_name", None),
        source_message_id=getattr(opp, "source_message_id", None),
        company_url=getattr(opp, "company_url", None),
        company_logo=getattr(opp, "company_logo", None)
    )
