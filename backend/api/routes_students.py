"""Student profile REST API routes and Resume Upload handling."""

import uuid
from tempfile import NamedTemporaryFile
import json
from pathlib import Path
from typing import Annotated, Optional, List
from fastapi import APIRouter, UploadFile, File, HTTPException, Query, Depends
from fastapi.responses import FileResponse
from pydantic import Field, StringConstraints, field_validator
from backend.models.student import Student
from backend.models.opportunity import Opportunity, StudentOpportunity
from backend.models.preferences import NotificationPreference
from backend.models.user import EmailRequest, UserRole
from backend.services.student_service import get_current_student, update_current_student
from backend.services.saved_service import get_saved_opportunities_for_student
from backend.services.preference_service import (
    get_notification_preferences,
    update_notification_preferences,
)
from backend.ai.resume_parser import parse_resume
from backend.utils.config import settings
from backend.utils.logger import get_logger
from backend.database.db import UserDB
from backend.api.deps import require_student

logger = get_logger("routes_students")

router = APIRouter(prefix="/api/student", tags=["Student Profile"])
plural_router = APIRouter(prefix="/api/students", tags=["Student Profile"])


ProfileText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]


class StudentProfileUpdate(Student):
    """Validate profile edits without applying new constraints to historical data."""

    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=128)]
    email: str = Field(default="student@example.com", max_length=255)
    education: str = Field(default="B.Tech", max_length=255)
    branch: str = Field(default="Computer Science & Engineering", max_length=255)
    graduation_year: int = Field(default=2026, ge=1900, le=2200)
    cgpa: Optional[float] = Field(default=None, ge=0, le=10, allow_inf_nan=False)
    phone: Optional[str] = Field(default=None, max_length=40, pattern=r"^[+0-9 .()\-]*$")
    bio: Optional[str] = Field(default="", max_length=2000)
    skills: List[ProfileText] = Field(default_factory=list, max_length=100)
    preferred_roles: List[ProfileText] = Field(default_factory=list, max_length=25)
    preferred_locations: List[ProfileText] = Field(default_factory=list, max_length=25)
    interests: List[ProfileText] = Field(default_factory=list, max_length=50)
    projects: List[ProfileText] = Field(default_factory=list, max_length=50)
    experience: List[ProfileText] = Field(default_factory=list, max_length=50)
    certifications: List[ProfileText] = Field(default_factory=list, max_length=50)

    @field_validator("email")
    @classmethod
    def validate_contact_email(cls, value: str) -> str:
        return EmailRequest(email=value).email


@router.get("", response_model=Student)
@plural_router.get("", response_model=Student, include_in_schema=False)
def get_student_profile(current_user: UserDB = Depends(require_student)):
    """Retrieve the current active student profile."""
    return get_current_student(student_id=current_user.id)


@router.put("", response_model=Student)
@plural_router.put("", response_model=Student, include_in_schema=False)
def save_student_profile(student: StudentProfileUpdate, current_user: UserDB = Depends(require_student)):
    """Update student profile details, academic records, and career preferences."""
    current = get_current_student(student_id=current_user.id)
    if student.resume_path and student.resume_path != current.resume_path:
        raise HTTPException(status_code=422, detail="Upload a PDF to change the resume.")
    changes = student.model_dump(exclude_unset=True, exclude={"resume_path"})
    if "email" not in changes and current.name == "Student Candidate":
        changes["email"] = current_user.email
    return update_current_student(current.model_copy(update=changes), student_id=current_user.id)


@router.post("/resume")
@plural_router.post("/resume", include_in_schema=False)
async def upload_student_resume(
    file: UploadFile = File(..., description="PDF Resume document"),
    apply_to_profile: bool = Query(False, description="Automatically update active student profile with extracted skills"),
    current_user: UserDB = Depends(require_student),
):
    """Upload PDF resume, validate format & size, extract structured fields, and optionally sync to profile."""
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(
            status_code=400,
            detail="Invalid file format. Only PDF documents (.pdf) are supported.",
        )

    # Read and check file size (limit to 10MB)
    max_bytes = 10 * 1024 * 1024
    content = await file.read(max_bytes + 1)
    if len(content) > max_bytes:
        raise HTTPException(
            status_code=400,
            detail="File size exceeds maximum allowed limit (10MB).",
        )
    if len(content) == 0:
        raise HTTPException(
            status_code=400,
            detail="Uploaded file is empty.",
        )

    # Magic byte validation for genuine PDF file
    if not content.startswith(b"%PDF-"):
        raise HTTPException(
            status_code=400,
            detail="Invalid file signature. Uploaded file is not a valid PDF document.",
        )

    # Parse before replacing or publishing any stored file.
    clean_stem = "".join(c for c in Path(file.filename).stem if c.isalnum() or c in ("_", "-"))[:80]
    safe_name = f"{current_user.id}_{uuid.uuid4().hex}_{clean_stem or 'resume'}.pdf"
    target_path = settings.RESUMES_DIR / safe_name
    temporary_path = None
    try:
        with NamedTemporaryFile(dir=settings.RESUMES_DIR, suffix=".pdf", delete=False) as temporary:
            temporary_path = Path(temporary.name)
            temporary.write(content)
        try:
            extracted = parse_resume(temporary_path)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from None
        except Exception:
            logger.exception("Resume parser could not read the upload")
            raise HTTPException(status_code=422, detail="Could not read this PDF. Use an unlocked PDF with selectable text.") from None
        temporary_path.replace(target_path)
    except OSError:
        logger.exception("Could not write uploaded resume")
        raise HTTPException(status_code=500, detail="Could not save the uploaded resume.") from None
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)

    student = get_current_student(student_id=current_user.id)
    student.resume_path = f"data/resumes/{target_path.name}"

    if apply_to_profile:
        # Merge extracted skills into student profile without duplicating
        existing_lower = {s.lower() for s in student.skills}
        for s in extracted.get("skills", []):
            if s.lower() not in existing_lower:
                student.skills.append(s)
                existing_lower.add(s.lower())

        if extracted.get("name") and student.name in ["Student Candidate", "Default Student"]:
            student.name = extracted["name"]
        if extracted.get("email") and student.email in ["student@example.com", ""]:
            student.email = extracted["email"]
        if extracted.get("phone") and not student.phone:
            student.phone = extracted["phone"]

        # If education was extracted, optionally update
        if extracted.get("education"):
            edu_entry = extracted["education"][0]
            if edu_entry.get("degree"):
                student.education = edu_entry["degree"]
            if edu_entry.get("branch"):
                student.branch = edu_entry["branch"]
            if edu_entry.get("graduation_year"):
                student.graduation_year = edu_entry["graduation_year"]
            if edu_entry.get("cgpa"):
                student.cgpa = edu_entry["cgpa"]

        if extracted.get("projects") and not student.projects:
            student.projects = extracted["projects"]
        if extracted.get("experience") and not student.experience:
            student.experience = extracted["experience"]
        if extracted.get("certifications") and not student.certifications:
            student.certifications = extracted["certifications"]

    try:
        update_current_student(student, student_id=current_user.id, mark_onboarded=apply_to_profile)
    except Exception:
        target_path.unlink(missing_ok=True)
        raise

    return {
        "status": "success",
        "message": "Resume uploaded and parsed successfully",
        "resume_path": student.resume_path,
        "extracted_data": extracted,
        "completeness_score": student.completeness_score(),
        "applied_to_profile": apply_to_profile,
    }


@router.get("/resume/download")
@plural_router.get("/resume/download", include_in_schema=False)
def download_student_resume(
    student_id: Optional[str] = Query(None, description="Student ID (admin only)"),
    current_user: UserDB = Depends(require_student),
):
    """Securely stream uploaded resume PDF only to authenticated owner or admin."""
    target_id = current_user.id
    if student_id and student_id != current_user.id:
        if current_user.role != UserRole.ADMIN.value:
            raise HTTPException(status_code=403, detail="Cannot access another student's resume")
        target_id = student_id

    student = get_current_student(student_id=target_id)
    if not student.resume_path:
        raise HTTPException(status_code=404, detail="No resume uploaded for this profile")

    # Resolve safely against ROOT_DIR and prevent path traversal
    resumes_dir = settings.RESUMES_DIR.resolve()
    stored_path = Path(student.resume_path)
    if stored_path.parent == Path("data/resumes"):
        full_path = (resumes_dir / stored_path.name).resolve()
    else:
        full_path = (settings.ROOT_DIR / stored_path).resolve()

    try:
        full_path.relative_to(resumes_dir)
    except ValueError:
        raise HTTPException(status_code=403, detail="Access denied to requested file path")

    if not full_path.name.startswith(f"{target_id}_") or full_path.suffix.lower() != ".pdf":
        raise HTTPException(status_code=403, detail="Access denied to requested resume")

    if not full_path.exists() or not full_path.is_file():
        raise HTTPException(status_code=404, detail="Resume file not found on disk")

    sanitized_filename = "".join(c for c in full_path.name if c.isalnum() or c in (".", "_", "-"))
    return FileResponse(
        path=str(full_path),
        media_type="application/pdf",
        filename=sanitized_filename,
    )


@router.get("/saved", response_model=List[StudentOpportunity])
@plural_router.get("/saved", response_model=List[StudentOpportunity], include_in_schema=False)
def get_student_saved_opportunities(current_user: UserDB = Depends(require_student)):
    """Retrieve all opportunities bookmarked by the active student (source metadata sanitized)."""
    full_opps = get_saved_opportunities_for_student(student_id=current_user.id)
    return [opp.to_student_dict() for opp in full_opps]


@router.get("/completeness")
@plural_router.get("/completeness", include_in_schema=False)
def get_student_profile_completeness(current_user: UserDB = Depends(require_student)):
    """Retrieve profile completeness percentage and missing section breakdown."""
    student = get_current_student(student_id=current_user.id)
    return student.completeness_breakdown()


@router.get("/preferences", response_model=NotificationPreference)
@plural_router.get("/preferences", response_model=NotificationPreference, include_in_schema=False)
def get_student_alert_preferences(current_user: UserDB = Depends(require_student)):
    """Retrieve active student alert and notification preferences."""
    return get_notification_preferences()


@router.put("/preferences", response_model=NotificationPreference)
@plural_router.put("/preferences", response_model=NotificationPreference, include_in_schema=False)
def save_student_alert_preferences(
    prefs: NotificationPreference,
    current_user: UserDB = Depends(require_student),
):
    """Update active student notification preferences."""
    return update_notification_preferences(prefs)


@router.post("/demo/{profile_key}")
@plural_router.post("/demo/{profile_key}", include_in_schema=False)
def switch_demo_profile(profile_key: str, current_user: UserDB = Depends(require_student)):
    """Switch active profile to a curated demonstration persona (Student A: AI/ML or Student B: Web/Backend)."""
    demo_file = settings.DATA_DIR / "demo_students.json"
    if not demo_file.exists():
        raise HTTPException(status_code=404, detail="demo_students.json not found")

    with open(demo_file, "r", encoding="utf-8") as f:
        demos = json.load(f)

    # Normalize key (support 'a', 'b', 'student_a', 'student_b')
    key = profile_key.lower().strip()
    if key in ("a", "aiml", "ai"):
        key = "student_a"
    elif key in ("b", "web", "backend", "fullstack"):
        key = "student_b"

    if key not in demos:
        raise HTTPException(status_code=404, detail=f"Demo profile '{profile_key}' not found. Valid options: student_a, student_b")

    target_data = demos[key]
    student = Student(**target_data)
    updated = update_current_student(student, student_id=current_user.id)

    return {
        "status": "success",
        "message": f"Active profile switched to {student.name} ({key})",
        "student": updated.to_dict(),
        "completeness": updated.completeness_breakdown(),
    }
