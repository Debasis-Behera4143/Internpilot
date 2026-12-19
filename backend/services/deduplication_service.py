"""Multi-signal Opportunity Deduplication Service.

Identifies duplicate opportunities appearing across multiple sources using
hierarchical signals without accidentally merging distinct roles at the same company.
"""

import re
import difflib
from typing import List, Tuple, Set, Optional
from datetime import date
from backend.models.opportunity import Opportunity
from backend.collectors.normalizer import normalize_url, normalize_company, clean_whitespace
from backend.utils.logger import get_logger

logger = get_logger("deduplication_service")

# Role distinguishing keywords that indicate DIFFERENT positions even at the same company
DISTINCT_ROLE_KEYWORDS = [
    {"frontend", "backend", "fullstack", "full-stack"},
    {"ios", "android"},
    {"mobile", "web"},
    {"devops", "sre", "cloud", "security"},
    {"ml", "machine learning", "data science", "data engineer", "data analyst", "business analyst"},
    {"hardware", "software", "firmware", "embedded"},
    {"product", "design", "ux", "ui", "marketing", "sales", "hr", "finance", "legal"}
]


def tokenize_title(title: str) -> Set[str]:
    """Tokenize and clean job title into canonical words."""
    clean = re.sub(r"[^a-zA-Z0-9\s]", " ", title.lower())
    stop_words = {"a", "an", "the", "and", "or", "in", "at", "for", "with", "to", "of", "level", "team"}
    tokens = {w for w in clean.split() if w and w not in stop_words and len(w) > 1}
    return tokens


def has_conflicting_role_keywords(title_a: str, title_b: str) -> bool:
    """Check if titles belong to fundamentally different specializations."""
    tokens_a = tokenize_title(title_a)
    tokens_b = tokenize_title(title_b)

    for keyword_cluster in DISTINCT_ROLE_KEYWORDS:
        a_matches = tokens_a & keyword_cluster
        b_matches = tokens_b & keyword_cluster
        # If both match the cluster but have no intersection, they are distinct roles!
        if a_matches and b_matches and not (a_matches & b_matches):
            return True
    return False


def is_duplicate(opp_a: Opportunity, opp_b: Opportunity) -> Tuple[bool, Optional[str]]:
    """Determine if two opportunities represent the exact same opening.
    Returns (is_dup, reason).
    """
    url_a = normalize_url(opp_a.apply_url)
    url_b = normalize_url(opp_b.apply_url)

    # Priority 1: Exact apply URL match (ignoring generic landing pages)
    if url_a and url_b and url_a == url_b:
        parsed_a = url_a.split("?")[0].rstrip("/")
        # Ensure it's not just a generic homepage like https://google.com
        if parsed_a.count("/") >= 3:
            return (True, "exact_apply_url")

    # Priority 2: Exact source URL match
    src_a = normalize_url(opp_a.source_url)
    src_b = normalize_url(opp_b.source_url)
    if src_a and src_b and src_a == src_b:
        parsed_src = src_a.split("?")[0].rstrip("/")
        if parsed_src.count("/") >= 3:
            return (True, "exact_source_url")

    # A Greenhouse board can advertise distinct requisitions with identical titles.
    board_a = opp_a.source_name or ""
    board_b = opp_b.source_name or ""
    if (board_a.startswith("https://boards-api.greenhouse.io/")
            or board_b.startswith("https://boards-api.greenhouse.io/")):
        return (False, None)

    # Priority 3: Same normalized company + title similarity
    comp_a = normalize_company(opp_a.company).lower()
    comp_b = normalize_company(opp_b.company).lower()

    # If companies differ, do NOT merge by title alone
    if comp_a != "unknown" and comp_b != "unknown" and comp_a == comp_b:
        title_a = clean_whitespace(opp_a.title)
        title_b = clean_whitespace(opp_b.title)

        # Exact title string match at the same company
        if title_a.lower() == title_b.lower():
            return (True, "exact_title_and_company")

        # Check for conflicting role keywords (e.g. Backend vs Frontend Engineer)
        if has_conflicting_role_keywords(title_a, title_b):
            return (False, None)

        tokens_a = tokenize_title(title_a)
        tokens_b = tokenize_title(title_b)

        if tokens_a and tokens_b:
            intersection = tokens_a & tokens_b
            union = tokens_a | tokens_b
            jaccard = len(intersection) / len(union)

            # High token overlap between titles at the same company (e.g., 'ML Intern' vs 'Machine Learning Intern')
            if jaccard >= 0.65:
                return (True, f"company_title_jaccard_{round(jaccard, 2)}")

        # String ratio similarity for slight spelling variations
        ratio = difflib.SequenceMatcher(None, title_a.lower(), title_b.lower()).ratio()
        if ratio >= 0.85:
            return (True, f"company_title_ratio_{round(ratio, 2)}")

    return (False, None)


def merge_opportunity_records(primary: Opportunity, secondary: Opportunity) -> Opportunity:
    """Merge duplicate records, enriching missing fields and combining unique metadata."""
    # Combine skills
    combined_skills = list(dict.fromkeys(primary.skills + secondary.skills))

    # Keep longer, more detailed description
    desc = primary.description if len(primary.description or "") >= len(secondary.description or "") else secondary.description

    # Merge sources and source names if different
    sources = set()
    for s in (primary.source, secondary.source):
        if s:
            for part in s.split(","):
                clean = part.strip()
                if clean:
                    sources.add(clean)
    merged_source = ", ".join(sorted(sources)) if sources else primary.source

    source_names = set()
    for sn in (getattr(primary, "source_name", None), getattr(secondary, "source_name", None)):
        if sn:
            for part in sn.split(","):
                clean = part.strip()
                if clean:
                    source_names.add(clean)
    merged_source_name = ", ".join(sorted(source_names)) if source_names else getattr(primary, "source_name", None)

    for source_name in (primary.source_name, secondary.source_name):
        if (source_name or "").startswith("https://boards-api.greenhouse.io/"):
            merged_source_name = source_name
            break

    # Retain all known source URLs
    source_urls = set()
    for su in (primary.source_url, secondary.source_url):
        if su and su.strip():
            source_urls.update(url.strip() for url in su.split(" | ") if url.strip())
    merged_source_url = " | ".join(sorted(source_urls)) if source_urls else primary.source_url

    # Prefer non-empty stipend
    stipend = primary.stipend or secondary.stipend
    salary = primary.salary or secondary.salary

    # Prefer explicit deadline
    deadline = primary.deadline or secondary.deadline

    # Prefer latest valid posted date so newly re-posted opportunities appear as fresh
    valid_dates = [d for d in (primary.posted_date, secondary.posted_date) if d]
    posted_date = max(valid_dates) if valid_dates else None

    # Conservative verification preservation: only preserve VERIFIED if one was truly VERIFIED
    # and neither candidate was flagged as REJECTED or PENDING_REVIEW
    if (primary.verification_status or "").upper() == "REJECTED" or (secondary.verification_status or "").upper() == "REJECTED":
        ver_status = "REJECTED"
    elif (primary.verification_status or "").upper() == "PENDING_REVIEW" or (secondary.verification_status or "").upper() == "PENDING_REVIEW":
        ver_status = "PENDING_REVIEW"
    elif (primary.verification_status or "").upper() == "VERIFIED":
        ver_status = "VERIFIED"
    elif (secondary.verification_status or "").upper() == "VERIFIED":
        ver_status = "VERIFIED"
    else:
        ver_status = "UNVERIFIED"

    # Preserve approval status
    merged_approval = "pending"
    if getattr(primary, "approval_status", "") == "approved" or getattr(secondary, "approval_status", "") == "approved":
        merged_approval = "approved"
    elif getattr(primary, "approval_status", "") == "rejected" and getattr(secondary, "approval_status", "") == "rejected":
        merged_approval = "rejected"

    # Merge company confidence and evidence
    comp_conf = max(getattr(primary, "company_confidence", 1.0) or 1.0, getattr(secondary, "company_confidence", 1.0) or 1.0)
    ev_parts = [
        part
        for evidence in (primary.company_evidence, secondary.company_evidence) if evidence
        for part in evidence.split("; ") if part
    ]
    merged_ev = "; ".join(dict.fromkeys(ev_parts)) if ev_parts else getattr(primary, "company_evidence", None)

    # Generate duplicate cluster ID
    import hashlib
    norm_comp = getattr(primary, "normalized_company", None) or primary.company or "unknown"
    cluster_seed = f"{norm_comp.lower().strip()}_{clean_whitespace(primary.title).lower()}"
    dup_group = f"dup_{hashlib.md5(cluster_seed.encode()).hexdigest()[:12]}"

    trust = primary.trust_level if (primary.trust_level and primary.trust_level != "UNVERIFIED_EXTERNAL") else (secondary.trust_level or "OFFICIAL_COMPANY")
    ver_method = primary.verification_method or secondary.verification_method or "AUTO_VERIFIED"
    source_chan = primary.source_channel or secondary.source_channel
    app_url = getattr(primary, "application_url", None) or getattr(secondary, "application_url", None) or primary.apply_url

    return Opportunity(
        id=primary.id or secondary.id,
        title=primary.title,
        company=primary.company if primary.company != "Unknown" else secondary.company,
        normalized_company=getattr(primary, "normalized_company", None) or (primary.company if primary.company != "Unknown" else secondary.company),
        company_confidence=comp_conf,
        company_evidence=merged_ev,
        confidence_score=max(getattr(primary, "confidence_score", 1.0) or 1.0, getattr(secondary, "confidence_score", 1.0) or 1.0),
        approval_status=merged_approval,
        duplicate_group=dup_group,
        rejection_reason=getattr(primary, "rejection_reason", None) or getattr(secondary, "rejection_reason", None),
        source_name=merged_source_name,
        source_message_id=getattr(primary, "source_message_id", None) or getattr(secondary, "source_message_id", None),
        company_url=getattr(primary, "company_url", None) or getattr(secondary, "company_url", None),
        description=desc,
        opportunity_type=primary.opportunity_type or secondary.opportunity_type,
        skills=combined_skills,
        location=primary.location if primary.location != "Not Specified" else secondary.location,
        remote=primary.remote or secondary.remote,
        stipend=stipend,
        salary=salary,
        experience=primary.experience or secondary.experience,
        eligibility=primary.eligibility or secondary.eligibility,
        deadline=deadline,
        source=merged_source,
        source_channel=source_chan,
        source_url=merged_source_url,
        apply_url=primary.apply_url or secondary.apply_url,
        application_url=app_url,
        posted_date=posted_date,
        collected_date=max([d for d in (primary.collected_date, secondary.collected_date) if d] or [date.today().isoformat()]),
        status="active" if ("active" in (primary.status, secondary.status) or "open" in (primary.status, secondary.status)) else primary.status,
        match_score=primary.match_score or secondary.match_score,
        missing_skills=primary.missing_skills or secondary.missing_skills,
        verification_status=ver_status,
        verification_checks=primary.verification_checks,
        verification_method=ver_method,
        trust_level=trust,
        company_logo=primary.company_logo or secondary.company_logo,
        verified_at=primary.verified_at or secondary.verified_at,
        verified_by=primary.verified_by or secondary.verified_by,
        verification_notes=primary.verification_notes or secondary.verification_notes,
        created_at=primary.created_at,
        source_id=primary.source_id or secondary.source_id
    )


def deduplicate_opportunities(opportunities: List[Opportunity]) -> Tuple[List[Opportunity], int]:
    """Deduplicate using indexed exact matches and company-scoped fuzzy matches."""
    if not opportunities:
        return ([], 0)

    unique_list: List[Opportunity] = []
    duplicates_count = 0
    apply_index = {}
    source_index = {}
    company_index = {}

    for candidate in opportunities:
        matched_idx = -1
        candidate_apply = normalize_url(candidate.apply_url)
        candidate_source = normalize_url(candidate.source_url)
        if candidate_apply in apply_index:
            matched_idx = apply_index[candidate_apply]
        elif candidate_source and candidate_source in source_index:
            matched_idx = source_index[candidate_source]
        else:
            is_greenhouse = (candidate.source_name or "").startswith("https://boards-api.greenhouse.io/")
            company_key = normalize_company(candidate.company).lower()
            if not is_greenhouse:
                for idx in company_index.get(company_key, []):
                    existing = unique_list[idx]
                    is_dup, reason = is_duplicate(candidate, existing)
                    if is_dup:
                        matched_idx = idx
                        logger.debug(f"Duplicate found ({reason}): '{candidate.title}' matched with '{existing.title}'")
                        break

        if matched_idx >= 0:
            # Merge candidate into existing
            unique_list[matched_idx] = merge_opportunity_records(unique_list[matched_idx], candidate)
            duplicates_count += 1
        else:
            matched_idx = len(unique_list)
            unique_list.append(candidate)
            company_key = normalize_company(candidate.company).lower()
            company_index.setdefault(company_key, []).append(matched_idx)

        merged = unique_list[matched_idx]
        if normalize_url(merged.apply_url):
            apply_index[normalize_url(merged.apply_url)] = matched_idx
        if normalize_url(merged.source_url):
            source_index[normalize_url(merged.source_url)] = matched_idx

    return (unique_list, duplicates_count)
