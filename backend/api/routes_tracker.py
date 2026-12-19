"""Application Tracker REST API routes."""

from typing import Annotated, List, Literal, Optional
from pydantic import BaseModel, Field, HttpUrl, StringConstraints, TypeAdapter, field_validator
from fastapi import APIRouter, HTTPException, Depends
from backend.models.application import Application
from backend.services.tracker_service import (
    get_all_applications,
    add_application,
    delete_application,
    update_application_status,
)
from backend.database.db import UserDB
from backend.api.deps import require_student

router = APIRouter(prefix="/api/applications", tags=["Application Tracker"])


ApplicationStatus = Literal["Saved", "Applied", "Under Review", "Interview", "Interviewing",
                            "Offer", "Offered", "Rejected", "Withdrawn"]
ApplicationLabel = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]
_http_url = TypeAdapter(HttpUrl)


class CreateApplicationRequest(BaseModel):
    company: ApplicationLabel
    role: ApplicationLabel
    status: ApplicationStatus = "Applied"
    notes: Optional[str] = Field("", max_length=5000)
    opportunity_id: Optional[str] = Field(None, max_length=64)
    apply_url: Optional[str] = Field("", max_length=2048)

    @field_validator("apply_url")
    @classmethod
    def validate_apply_url(cls, value: Optional[str]) -> Optional[str]:
        if value:
            parsed = _http_url.validate_python(value)
            if parsed.username is not None or parsed.password is not None:
                raise ValueError("Application links cannot contain credentials")
        return value


class UpdateStatusRequest(BaseModel):
    status: ApplicationStatus
    notes: Optional[str] = Field(None, max_length=5000)


@router.get("", response_model=List[Application])
def list_applications(current_user: UserDB = Depends(require_student)):
    """Retrieve applications for the authenticated student."""
    return get_all_applications(student_id=current_user.id)


@router.post("", response_model=Application)
def track_application(
    req: CreateApplicationRequest,
    current_user: UserDB = Depends(require_student),
):
    """Log a new job or internship application for the authenticated student."""
    return add_application(
        company=req.company,
        role=req.role,
        status=req.status,
        notes=req.notes or "",
        opportunity_id=req.opportunity_id,
        apply_url=req.apply_url or "",
        student_id=current_user.id,
    )


@router.patch("/{app_id}", response_model=Application)
@router.put("/{app_id}", response_model=Application)
def update_status(
    app_id: str,
    req: UpdateStatusRequest,
    current_user: UserDB = Depends(require_student),
):
    """Update application status (e.g. Applied -> Interviewing -> Offer)."""
    updated = update_application_status(
        app_id,
        req.status,
        notes=req.notes,
        student_id=current_user.id,
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Application not found or unauthorized")
    return updated


@router.delete("/{app_id}", status_code=204)
def remove_application(app_id: str, current_user: UserDB = Depends(require_student)):
    """Remove an application from the authenticated student's tracker."""
    if not delete_application(app_id, student_id=current_user.id):
        raise HTTPException(status_code=404, detail="Application not found")
