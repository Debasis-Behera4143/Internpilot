"""Opportunities REST API routes supporting filtering, ingestion, stats, submissions, and source privacy."""

from secrets import compare_digest
from typing import List, Optional, Dict, Any, Union, Literal, Annotated
from datetime import date
from pydantic import BaseModel, Field, HttpUrl, StringConstraints
from fastapi import APIRouter, HTTPException, Query, Response, Depends, Header

from backend.utils.config import settings
from backend.models.opportunity import Opportunity, StudentOpportunity
from backend.models.user import UserRole
from backend.services.opportunity_service import (
    get_all_opportunities,
    save_opportunity,
    get_opportunity_stats,
)
from backend.services.ingestion_service import run_ingestion_pipeline
from backend.collectors.normalizer import normalize_opportunity
from backend.database.db import UserDB
from backend.api.deps import get_current_user_optional, require_admin, require_student
from backend.services.saved_service import (
    save_opportunity_for_student,
    unsave_opportunity_for_student,
    get_saved_opportunities_for_student,
    get_saved_opportunity_ids,
)

router = APIRouter(prefix="/api/opportunities", tags=["Opportunities"])


ListingLabel = Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=255)]
ListingSkill = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


class SubmitOpportunityRequest(BaseModel):
    """Schema for employer or college submitted opportunities."""
    title: ListingLabel = Field(..., description="Job / internship title")
    company: ListingLabel = Field(..., description="Hiring organization name")
    description: Annotated[str, StringConstraints(strip_whitespace=True, min_length=10, max_length=12000)] = Field(..., description="Role description and requirements")
    apply_url: HttpUrl = Field(..., description="Valid application URL")
    submission_type: Literal["employer", "college"] = Field(default="employer", description="'employer' or 'college'")
    opportunity_type: Optional[str] = Field(default="internship", max_length=64, description="internship, full-time, research, etc.")
    skills: Optional[List[ListingSkill]] = Field(default_factory=list, max_length=40, description="Target technical skills")
    location: Optional[str] = Field(default="Remote", max_length=255, description="City / state or Remote")
    remote: Optional[bool] = Field(default=True, description="Remote work availability")
    stipend: Optional[str] = Field(default=None, max_length=255, description="Stipend or compensation")
    salary: Optional[str] = Field(default=None, max_length=255, description="Annual compensation")
    deadline: Optional[date] = Field(default=None, description="Application deadline (YYYY-MM-DD)")
    eligibility: Optional[str] = Field(default="All eligible students", max_length=500, description="Academic eligibility criteria")
    experience: Optional[str] = Field(default="Fresher / Student", max_length=255, description="Experience level")


@router.get("")
def list_opportunities(
    response: Response,
    title: Optional[str] = Query(None, max_length=120, description="Filter by job title"),
    q: Optional[str] = Query(None, max_length=200, description="Search by title, company, skill, location or description text"),
    query: Optional[str] = Query(None, max_length=200, description="Alternative alias for search query"),
    source: Optional[str] = Query(None, max_length=120, description="Filter by source platform"),
    type: Optional[str] = Query(None, max_length=120, description="Filter by opportunity type (internship, job, etc.)"),
    opportunity_type: Optional[str] = Query(None, max_length=120, description="Filter by opportunity type"),
    location: Optional[str] = Query(None, max_length=120, description="Filter by location"),
    remote: Optional[bool] = Query(None, description="Filter for remote opportunities"),
    work_mode: Optional[Literal["remote", "hybrid", "on-site", "onsite", "in-office"]] = Query(None, description="Work mode: remote, hybrid, on-site"),
    experience: Optional[str] = Query(None, max_length=120, description="Experience level: Fresher, Experienced, etc."),
    company: Optional[str] = Query(None, max_length=120, description="Filter by company name"),
    posted_within_days: Optional[int] = Query(None, ge=1, le=365, description="Posted within last N days"),
    has_salary: Optional[bool] = Query(None, description="Filter for listings with salary or stipend"),
    verified_only: Optional[bool] = Query(None, description="Filter for verified opportunities only"),
    verification_status: Optional[str] = Query(None, max_length=120, description="Filter by verification status (Admin only)"),
    skill: Optional[str] = Query(None, max_length=120, description="Filter by required skill"),
    status: Optional[str] = Query(None, max_length=120, description="Filter by lifecycle status"),
    sort_by: Literal["newest", "relevance", "most_relevant", "deadline", "deadline_soon",
                     "stipend", "highest_stipend", "salary", "title", "company"] = Query("newest", description="Sort order: newest, relevance, deadline, stipend, title, company"),
    limit: int = Query(50, ge=1, le=500, description="Number of results per page"),
    offset: Optional[int] = Query(None, ge=0, le=1000000, description="Offset for pagination"),
    page: Optional[int] = Query(None, ge=1, le=1000000, description="Page number (1-indexed)"),
    current_user: Optional[UserDB] = Depends(get_current_user_optional),
):
    """Retrieve filtered list of opportunities. Students ONLY receive published VERIFIED opportunities."""
    is_admin = current_user and current_user.role == UserRole.ADMIN.value
    
    # Calculate offset from page if specified
    calc_offset = 0
    if page is not None and page > 0:
        calc_offset = (page - 1) * limit
    elif offset is not None:
        calc_offset = offset

    # Strict Publishing Gate: Non-admin students only ever see APPROVED & VERIFIED opportunities
    effective_verified_only = True if not is_admin else verified_only
    effective_approval_status = "approved" if not is_admin else None
    effective_status = "active" if not is_admin else status
    effective_query = q if q is not None else query
    effective_type = type if type is not None else opportunity_type

    items, total_count = get_all_opportunities(
        query=(effective_query or "").strip() or None,
        title=(title or "").strip() or None,
        opportunity_type=effective_type,
        source=source,
        location=location,
        remote_only=remote,
        work_mode=work_mode,
        experience=experience,
        company=company,
        posted_within_days=posted_within_days,
        has_salary=has_salary,
        verified_only=effective_verified_only,
        verification_status=verification_status if is_admin else None,
        approval_status=effective_approval_status,
        skill=skill,
        status=effective_status,
        limit=limit,
        offset=calc_offset,
        sort_by=sort_by,
        return_total=True
    )

    current_page = (calc_offset // limit) + 1 if limit > 0 else 1
    total_pages = max(1, (total_count + limit - 1) // limit) if limit > 0 else 1

    # Set detailed pagination headers
    response.headers["X-Total-Count"] = str(total_count)
    response.headers["X-Total-Returned"] = str(len(items))
    response.headers["X-Page"] = str(current_page)
    response.headers["X-Total-Pages"] = str(total_pages)
    response.headers["X-Offset"] = str(calc_offset)
    response.headers["X-Limit"] = str(limit)

    if is_admin:
        return [opp.to_dict() for opp in items]
    
    # Strict fail-closed defense-in-depth: students ONLY receive APPROVED, VERIFIED, and non-expired opportunities
    today_iso = date.today().isoformat()
    verified_student_items = [
        opp for opp in items
        if (opp.verification_status or "").upper() == "VERIFIED"
        and (getattr(opp, "approval_status", "") == "approved" or getattr(opp, "approval_status", None) is None)
        and opp.status in ("active", "open")
        and (not opp.deadline or opp.deadline >= today_iso)
    ]
    return [opp.to_student_dict() for opp in verified_student_items]


@router.get("/stats")
def get_stats() -> Dict[str, Any]:
    """Retrieve statistical summary of opportunities by status, source, and type."""
    return get_opportunity_stats()


@router.post("/ingest")
def trigger_ingestion(admin_user: UserDB = Depends(require_admin)):
    """Trigger the unified opportunity ingestion engine (Admin only)."""
    report = run_ingestion_pipeline()
    return {
        "status": "success",
        "message": f"Ingestion completed. {report.get('new_added', 0)} new opportunities added.",
        "report": report
    }


@router.get("/sync/status")
def get_sync_status(response: Response):
    """Return the public status used by the jobs board."""
    from backend.services.scheduler_service import get_scheduler_status
    response.headers["Cache-Control"] = "no-store"
    data = get_scheduler_status()
    return {
        "active": data["active"],
        "is_ingesting": data["is_ingesting"],
        "interval_minutes": data["interval_minutes"],
        "last_run_time": data["last_run_time"],
        "last_error": bool(data["last_error"]),
        "run_history": [
            {key: run[key] for key in ("timestamp", "status", "found", "saved", "verified") if key in run}
            for run in data["run_history"]
        ],
    }


@router.get("/sync/admin-status")
def get_admin_sync_status(response: Response, admin_user: UserDB = Depends(require_admin)):
    from backend.services.scheduler_service import get_scheduler_status
    response.headers["Cache-Control"] = "no-store"
    return get_scheduler_status()


@router.post("/refresh")
async def refresh_opportunities(background: bool = False, admin_user: UserDB = Depends(require_admin)):
    """Trigger an on-demand refresh of all opportunity sources so newly posted jobs appear immediately."""
    from backend.services.scheduler_service import start_ingestion, trigger_immediate_ingestion
    if background:
        run_id, started = start_ingestion()
        return {"status": "started" if started else "running", "run_id": run_id}
    report = await trigger_immediate_ingestion()
    if report is None:
        return {"status": "running", "message": "A source sync is already running."}
    if report.get("status") == "error":
        raise HTTPException(status_code=503, detail="The job sources could not be refreshed.")
    return {
        "status": "partial" if report.get("errors") else "success",
        "message": f"Published {report.get('published', 0)} new opportunities.",
        "report": report
    }


class TelegramWebhookPayload(BaseModel):
    channel: str = Field(..., pattern=r"^[A-Za-z0-9_]{1,64}$", description="Channel username or handle without @")
    message_text: str = Field(..., min_length=1, max_length=10000, description="Raw text of the telegram post")
    post_url: Optional[str] = Field(default=None, max_length=2048, description="Direct URL of the post")
    message_id: Optional[str] = Field(default=None, max_length=64, description="Message identifier")
    links: Optional[List[str]] = Field(default_factory=list, max_length=30, description="Application or reference links")


@router.post("/webhook/telegram")
def ingest_telegram_webhook(
    payload: TelegramWebhookPayload,
    secret: Optional[str] = Header(None, alias="X-Telegram-Bot-Api-Secret-Token"),
):
    """Receive instant webhook notifications from configured Telegram forwarders."""
    expected = settings.TELEGRAM_WEBHOOK_SECRET
    if not expected:
        raise HTTPException(status_code=503, detail="Telegram webhook is disabled")
    if not secret or not compare_digest(secret.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(status_code=401, detail="Telegram webhook authentication required")
    from backend.collectors.telegram_collector import TelegramCollector
    from backend.collectors.base_collector import BaseCollector

    col = TelegramCollector(channels=[payload.channel])
    opp = col.extract_opportunity_from_text(
        text=payload.message_text,
        source_url=payload.post_url or f"https://t.me/{payload.channel}",
        channel=payload.channel,
        post_links=payload.links,
        source_message_id=payload.message_id
    )

    if not opp:
        return {
            "status": "ignored",
            "message": "Message received but does not evaluate to a genuine student opportunity."
        }

    class WebhookCollector(BaseCollector):
        def __init__(self, single_opp):
            super().__init__(name=f"Telegram Webhook (@{payload.channel})")
            self.single_opp = single_opp
        def collect(self):
            return [self.single_opp]

    report = run_ingestion_pipeline(collectors=[WebhookCollector(opp)], allow_sample_fallback=False)
    return {
        "status": "success",
        "message": f"Opportunity extracted from @{payload.channel} and published.",
        "opportunity": opp.to_dict(),
        "report": report
    }


@router.post("/submit")
def submit_opportunity(
    req: SubmitOpportunityRequest,
    current_user: Optional[UserDB] = Depends(get_current_user_optional),
):
    """Submit a verified employer or college opportunity listing."""
    if req.apply_url.username is not None or req.apply_url.password is not None:
        raise HTTPException(status_code=422, detail="Application links cannot contain credentials")
    if req.deadline and req.deadline < date.today():
        raise HTTPException(status_code=422, detail="Application deadline must be today or later")

    is_employer = (req.submission_type.lower() == "employer")
    src_type = "Employer Submission" if is_employer else "College Submission"
    trust = "EMPLOYER_SUBMITTED" if is_employer else "COLLEGE_SUBMITTED"
    ver_method = "EMPLOYER_SUBMISSION" if is_employer else "COLLEGE_PORTAL"

    opp = Opportunity(
        title=req.title.strip(),
        company=req.company.strip(),
        description=req.description.strip(),
        opportunity_type=req.opportunity_type or "internship",
        skills=req.skills or [],
        location=req.location or "Remote",
        remote=req.remote if req.remote is not None else True,
        stipend=req.stipend,
        salary=req.salary,
        deadline=req.deadline.isoformat() if req.deadline else None,
        eligibility=req.eligibility or "All eligible students",
        experience=req.experience or "Fresher / Student",
        source=src_type,
        source_url=str(req.apply_url),
        apply_url=str(req.apply_url),
        posted_date=date.today().isoformat(),
        status="active",
        trust_level=trust,
        verification_status="PENDING_REVIEW",
        verification_method=ver_method,
        verification_notes=f"Submitted via {req.submission_type} submission portal"
    )

    normalized = normalize_opportunity(opp)
    saved = save_opportunity(normalized)
    
    is_admin = current_user and current_user.role == UserRole.ADMIN.value
    if is_admin:
        return saved.to_dict()
    return saved.to_student_dict()


@router.get("/saved")
def list_saved_opportunities(current_user: UserDB = Depends(require_student)):
    """Retrieve all opportunities saved/bookmarked by the student."""
    student_id = current_user.id
    items = get_saved_opportunities_for_student(student_id=student_id)
    is_admin = current_user and current_user.role == UserRole.ADMIN.value
    if is_admin:
        return [opp.to_dict() for opp in items]
    return [opp.to_student_dict() for opp in items]


@router.get("/saved/ids")
def list_saved_opportunity_ids(current_user: UserDB = Depends(require_student)):
    """Retrieve list of opportunity IDs bookmarked by the student."""
    student_id = current_user.id
    return {"saved_ids": get_saved_opportunity_ids(student_id=student_id)}


@router.post("/{opp_id}/save")
def save_single_opportunity(
    opp_id: str,
    current_user: UserDB = Depends(require_student),
):
    """Bookmark an opportunity for later reference."""
    student_id = current_user.id
    try:
        bookmark = save_opportunity_for_student(opp_id, student_id=student_id)
        return {"status": "success", "message": f"Opportunity {opp_id} saved", "bookmark": bookmark.to_dict()}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@router.delete("/{opp_id}/save")
def unsave_single_opportunity(
    opp_id: str,
    current_user: UserDB = Depends(require_student),
):
    """Remove an opportunity bookmark."""
    student_id = current_user.id
    removed = unsave_opportunity_for_student(opp_id, student_id=student_id)
    if not removed:
        raise HTTPException(status_code=404, detail=f"Bookmark for opportunity {opp_id} not found")
    return {"status": "success", "message": f"Opportunity {opp_id} unsaved"}


@router.get("/{opp_id}")
def get_opportunity(
    opp_id: str,
    current_user: Optional[UserDB] = Depends(get_current_user_optional),
):
    """Retrieve single opportunity by ID with role-based source privacy and verification enforcement."""
    is_admin = current_user and current_user.role == UserRole.ADMIN.value
    opportunities = get_all_opportunities(
        verified_only=None if is_admin else True,
        approval_status=None if is_admin else "approved",
        opportunity_id=opp_id,
        limit=1,
    )
    for opp in opportunities:
        if opp.id == opp_id:
            if not is_admin:
                today_iso = date.today().isoformat()
                if (
                    opp.verification_status != "VERIFIED"
                    or opp.status not in ("active", "open")
                    or (opp.deadline and opp.deadline < today_iso)
                ):
                    raise HTTPException(status_code=404, detail="Opportunity not found")
                return opp.to_student_dict()
            return opp.to_dict()
    raise HTTPException(status_code=404, detail="Opportunity not found")
