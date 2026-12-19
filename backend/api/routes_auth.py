"""Authentication routes: registration, login, logout, and current user info with security auditing and brute-force protection."""

import hashlib
import uuid
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.database.db import get_db, UserDB, StudentDB
from backend.models.user import (
    UserRegisterRequest,
    UserLoginRequest,
    GoogleLoginRequest,
    ForgotPasswordRequest,
    ResetPasswordRequest,
    EmailRequest,
    UserResponse,
    TokenResponse,
    UserRole,
)
from backend.utils.security import (
    ACCESS_TOKEN_EXPIRE_MINUTES,
    hash_password,
    verify_password,
    create_access_token,
    revoke_token,
    check_login_lockout,
    record_failed_login,
    reset_failed_logins,
)
from backend.api.deps import SESSION_COOKIE, get_current_user, get_token_from_request, get_current_user_optional
from backend.services.audit_service import log_audit_event
from backend.services.password_reset_service import deliver_recovery_email, recovery_available, request_password_reset, reset_password
from backend.utils.config import Settings as settings

router = APIRouter(prefix="/api/auth", tags=["Authentication"])
_DUMMY_PASSWORD_HASH = hash_password(uuid.uuid4().hex)


def _set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        SESSION_COOKIE, token, max_age=ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        httponly=True, secure=settings.APP_ENV not in {"development", "testing"},
        samesite="lax", path="/",
    )
    response.headers["Cache-Control"] = "no-store"


@router.post("/register", response_model=TokenResponse, status_code=status.HTTP_201_CREATED)
def register_student(req: UserRegisterRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    """Register a new student account, create their student profile, and issue JWT."""
    client_ip = request.client.host if request.client else "127.0.0.1"

    if req.password != req.confirm_password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Passwords do not match",
        )

    clean_email = req.email.strip().lower()
    if clean_email == (settings.ADMIN_EMAIL or "").strip().lower():
        raise HTTPException(status_code=400, detail="Email address is unavailable")
    existing_user = db.query(UserDB).filter(UserDB.email == clean_email).first()
    if existing_user:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Email address is already registered",
        )

    user_id = f"usr_{uuid.uuid4().hex[:12]}"
    hashed_pwd = hash_password(req.password)

    new_user = UserDB(
        id=user_id,
        email=clean_email,
        password_hash=hashed_pwd,
        role=UserRole.STUDENT.value,
        is_active=True,
    )
    db.add(new_user)

    # Automatically create student profile bound to this user
    student_profile = StudentDB(
        id=user_id,
        user_id=user_id,
        name=req.name.strip(),
        email=clean_email,
        skills="[]",
        preferred_roles="[]",
        preferred_locations="[]",
        remote_preference=True,
        interests="[]",
        projects="[]",
        experience="[]",
        certifications="[]",
    )
    db.add(student_profile)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=400, detail="Email address is unavailable") from None
    db.refresh(new_user)

    log_audit_event(
        db=db,
        event_type="STUDENT_REGISTER",
        actor=clean_email,
        target=user_id,
        details={"name": req.name.strip()},
        ip_address=client_ip
    )

    token = create_access_token({
        "sub": new_user.id,
        "email": new_user.email,
        "role": new_user.role,
        "ver": new_user.session_version,
    })

    _set_session_cookie(response, token)
    return TokenResponse(
        access_token=token,
        token_type="bearer",
        user=UserResponse(
            id=new_user.id,
            email=new_user.email,
            role=new_user.role,
            name=student_profile.name,
            is_active=new_user.is_active,
            auth_provider=new_user.auth_provider or "local",
            is_onboarded=bool(new_user.is_onboarded),
            created_at=new_user.created_at.isoformat() if new_user.created_at else None,
        ),
        is_new_user=True,
        redirect_url="/",
    )


@router.post("/login", response_model=TokenResponse)
def login_user(req: UserLoginRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    """Authenticate user with email/password and issue JWT with brute force protection."""
    client_ip = request.client.host if request.client else "127.0.0.1"
    clean_email = req.email.strip().lower()

    # 1. Check brute-force lockout on both email and IP
    is_locked_email, remaining_email = check_login_lockout(clean_email)
    is_locked_ip, remaining_ip = check_login_lockout(client_ip)

    if is_locked_email or is_locked_ip:
        remaining = max(remaining_email, remaining_ip)
        log_audit_event(
            db=db,
            event_type="SECURITY_FAILURE",
            actor=clean_email,
            target="login_lockout",
            details={"reason": "Account or IP temporarily locked due to excessive failed attempts", "remaining_seconds": remaining},
            ip_address=client_ip
        )
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many failed login attempts. Temporarily locked for security. Please try again in {remaining} seconds.",
            headers={"Retry-After": str(remaining)},
        )

    user = db.query(UserDB).filter(UserDB.email == clean_email).first()

    is_valid = verify_password(req.password, user.password_hash if user else _DUMMY_PASSWORD_HASH)
    if settings.APP_ENV not in {"development", "testing"} and user:
        uses_demo_admin = user.role == UserRole.ADMIN.value and req.password == "CareerHubAdmin2026!"
        uses_demo_student = user.id == "default_student" and req.password == "DefaultStudentPass123!"
        if uses_demo_admin or uses_demo_student:
            is_valid = False

    if not user or not is_valid:
        # Record failed attempt
        fails_email = record_failed_login(clean_email)
        record_failed_login(client_ip)
        log_audit_event(
            db=db,
            event_type="FAILED_LOGIN",
            actor=clean_email,
            target="auth",
            details={"attempt_count": fails_email},
            ip_address=client_ip
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )

    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Account is currently inactive. Contact support.",
        )

    # Reset brute-force failures on success
    reset_failed_logins(clean_email)
    reset_failed_logins(client_ip)

    # Fetch name if student
    name = None
    if user.role == UserRole.STUDENT.value:
        student = db.query(StudentDB).filter(StudentDB.id == user.id).first()
        if student:
            name = student.name
    elif user.role == UserRole.ADMIN.value:
        name = "Administrator"

    token = create_access_token({
        "sub": user.id,
        "email": user.email,
        "role": user.role,
        "ver": user.session_version,
    })

    event_type = "ADMIN_LOGIN" if user.role == UserRole.ADMIN.value else "STUDENT_LOGIN"
    log_audit_event(
        db=db,
        event_type=event_type,
        actor=user.email,
        target=user.id,
        ip_address=client_ip
    )

    redirect_url = "/admin" if user.role == UserRole.ADMIN.value else "/"

    _set_session_cookie(response, token)
    return TokenResponse(
        access_token=token,
        token_type="bearer",
        user=UserResponse(
            id=user.id,
            email=user.email,
            role=user.role,
            name=name,
            is_active=user.is_active,
            auth_provider=user.auth_provider or "local",
            is_onboarded=bool(user.is_onboarded),
            created_at=user.created_at.isoformat() if user.created_at else None,
        ),
        is_new_user=False,
        redirect_url=redirect_url,
    )


@router.post("/logout")
def logout_user(request: Request, response: Response, db: Session = Depends(get_db)):
    """Logout endpoint that invalidates the caller's JWT token on the server."""
    token = get_token_from_request(request)
    client_ip = request.client.host if request.client else "127.0.0.1"

    current_user = get_current_user_optional(request, db=db)
    if current_user and token and not revoke_token(token):
        raise HTTPException(status_code=503, detail="Could not end this session. Please try again.")
    actor_email = current_user.email if current_user else "anonymous"

    log_audit_event(
        db=db,
        event_type="LOGOUT",
        actor=actor_email,
        ip_address=client_ip
    )

    response.delete_cookie(SESSION_COOKIE, path="/")
    response.headers["Cache-Control"] = "no-store"
    return {"status": "success", "message": "Signed out"}


@router.get("/me", response_model=UserResponse)
def get_me(response: Response, current_user: UserDB = Depends(get_current_user), db: Session = Depends(get_db)):
    """Return the profile information for the authenticated user."""
    response.headers["Cache-Control"] = "no-store"
    name = None
    if current_user.role == UserRole.STUDENT.value:
        student = db.query(StudentDB).filter(StudentDB.id == current_user.id).first()
        if student:
            name = student.name
    elif current_user.role == UserRole.ADMIN.value:
        name = "Administrator"

    return UserResponse(
        id=current_user.id,
        email=current_user.email,
        role=current_user.role,
        name=name,
        is_active=current_user.is_active,
        auth_provider=current_user.auth_provider or "local",
        is_onboarded=bool(current_user.is_onboarded),
        created_at=current_user.created_at.isoformat() if current_user.created_at else None,
    )


@router.get("/password-recovery/config")
def recovery_config():
    return {"available": recovery_available()}


@router.post("/forgot-password", status_code=202)
def forgot_password(req: ForgotPasswordRequest, response: Response, background: BackgroundTasks, db: Session = Depends(get_db)):
    """Return the same response for every account lookup."""
    if not recovery_available():
        raise HTTPException(status_code=503, detail="Email password recovery is currently unavailable.")
    delivery = request_password_reset(db, req.email)
    if delivery:
        background.add_task(deliver_recovery_email, *delivery)
    response.headers["Cache-Control"] = "no-store"
    return {"message": "If this address can receive a recovery link, check its inbox."}


@router.post("/reset-password", status_code=204)
def complete_password_reset(req: ResetPasswordRequest, response: Response, db: Session = Depends(get_db)):
    if req.password != req.confirm_password:
        raise HTTPException(status_code=422, detail="Passwords do not match.")
    if not reset_password(db, req.token, req.password):
        raise HTTPException(status_code=400, detail="This recovery link is invalid or has expired.")
    response.delete_cookie(SESSION_COOKIE, path="/")
    response.headers["Cache-Control"] = "no-store"


@router.get("/google/config")
def google_config():
    return {"client_id": settings.GOOGLE_CLIENT_ID}


def _verify_google_token(credential: str) -> dict:
    if not settings.GOOGLE_CLIENT_ID:
        raise HTTPException(status_code=503, detail="Google sign-in is currently unavailable.")

    from google.auth.exceptions import GoogleAuthError
    from google.auth.transport.requests import Request as GoogleRequest
    from google.oauth2 import id_token

    try:
        return id_token.verify_oauth2_token(credential, GoogleRequest(), settings.GOOGLE_CLIENT_ID)
    except (GoogleAuthError, ValueError):
        raise HTTPException(status_code=401, detail="Google could not verify this sign-in.") from None


@router.post("/google", response_model=TokenResponse)
def google_auth(req: GoogleLoginRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    """Authenticate a student using Google's stable subject identifier."""
    claims = _verify_google_token(req.credential)
    subject = claims.get("sub")
    if not isinstance(subject, str) or not subject or claims.get("email_verified") is not True:
        raise HTTPException(status_code=401, detail="A verified Google account is required.")
    try:
        email = EmailRequest(email=claims.get("email")).email
    except ValueError:
        raise HTTPException(status_code=401, detail="Google returned an invalid email address.") from None

    user_id = "usr_google_" + hashlib.sha256(subject.encode("utf-8")).hexdigest()[:32]
    user = db.get(UserDB, user_id)
    is_new_user = user is None
    name = (claims.get("name") or email.split("@", 1)[0]).strip()[:128] or email.split("@", 1)[0][:128]
    if user is None:
        reserved_email = (settings.ADMIN_EMAIL or "").strip().lower()
        if email == reserved_email or db.query(UserDB).filter_by(email=email).first():
            raise HTTPException(status_code=409, detail="This account requires its original sign-in method.")
        user = UserDB(id=user_id, email=email, password_hash=hash_password(uuid.uuid4().hex),
                      role=UserRole.STUDENT.value, is_active=True, auth_provider="google")
        db.add(user)
        db.add(StudentDB(id=user_id, user_id=user_id, name=name, email=email))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(status_code=409, detail="Could not create the Google account.") from None
    elif not user.is_active or user.role != UserRole.STUDENT.value or user.auth_provider != "google":
        raise HTTPException(status_code=403, detail="Google sign-in is unavailable for this account.")
    else:
        student = db.get(StudentDB, user.id)
        if student and student.name:
            name = student.name

    log_audit_event(
        db=db, event_type="GOOGLE_REGISTER" if is_new_user else "GOOGLE_LOGIN",
        actor=user.email, target=user.id,
        ip_address=request.client.host if request.client else "127.0.0.1",
    )
    token = create_access_token({"sub": user.id, "email": user.email, "role": user.role, "ver": user.session_version})
    _set_session_cookie(response, token)
    return TokenResponse(
        access_token=token,
        user=UserResponse(
            id=user.id, email=user.email, role=user.role, name=name,
            is_active=user.is_active, auth_provider=user.auth_provider,
            is_onboarded=bool(user.is_onboarded),
            created_at=user.created_at.isoformat() if user.created_at else None,
        ),
        is_new_user=is_new_user,
    )
