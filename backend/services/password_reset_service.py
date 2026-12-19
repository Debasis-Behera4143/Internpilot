"""Email recovery for active student accounts using a local password."""

from email.message import EmailMessage
from hashlib import sha256
from secrets import token_urlsafe
import smtplib
import ssl
import time
from urllib.parse import urlsplit
import uuid

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.database.db import PasswordResetDB, UserDB
from backend.utils.config import settings
from backend.utils.logger import get_logger
from backend.utils.security import hash_password

logger = get_logger("password_reset")
RESET_LIFETIME_SECONDS = 20 * 60


def recovery_available() -> bool:
    try:
        origin = urlsplit(settings.PASSWORD_RESET_ORIGIN)
        return bool(settings.SMTP_HOST and settings.SMTP_FROM and origin.scheme == "https"
                    and origin.hostname and not origin.username and not origin.password
                    and not any((origin.path, origin.query, origin.fragment)))
    except ValueError:
        return False


def _deliver_link(email: str, token: str) -> None:
    message = EmailMessage()
    message["From"] = settings.SMTP_FROM
    message["To"] = email
    message["Subject"] = "Reset your InternPilot password"
    link = f"{settings.PASSWORD_RESET_ORIGIN}/#reset={token}"
    message.set_content(f"Open this link within 20 minutes to reset your InternPilot password:\n{link}\n"
                        "If you did not request this, you can ignore this message.")
    context = ssl.create_default_context()
    connection = (smtplib.SMTP_SSL(settings.SMTP_HOST, settings.SMTP_PORT, timeout=8, context=context)
                  if settings.SMTP_PORT == 465 else smtplib.SMTP(settings.SMTP_HOST, settings.SMTP_PORT, timeout=8))
    with connection as smtp:
        if settings.SMTP_PORT != 465:
            smtp.starttls(context=context)
        if settings.SMTP_USERNAME:
            smtp.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD)
        smtp.send_message(message)


def request_password_reset(db: Session, email: str) -> tuple[str, str] | None:
    user = db.scalar(select(UserDB).where(
        UserDB.email == email, UserDB.is_active.is_(True), UserDB.role == "STUDENT",
        UserDB.auth_provider == "local",
    ))
    if user is None:
        return None
    token = token_urlsafe(32)
    token_hash = sha256(token.encode()).hexdigest()
    user_id = user.id
    now = int(time.time())
    db.execute(delete(PasswordResetDB).where(
        (PasswordResetDB.user_id == user_id) | (PasswordResetDB.expires_at <= now)
    ))
    db.add(PasswordResetDB(token_hash=token_hash, user_id=user_id, expires_at=now + RESET_LIFETIME_SECONDS))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        return None
    return email, token


def deliver_recovery_email(email: str, token: str) -> None:
    try:
        _deliver_link(email, token)
    except (OSError, smtplib.SMTPException, ValueError):
        logger.warning("Password recovery email delivery failed")


def reset_password(db: Session, token: str, new_password: str) -> bool:
    token_hash = sha256(token.encode()).hexdigest()
    claimed = db.execute(
        delete(PasswordResetDB).where(PasswordResetDB.token_hash == token_hash,
                                     PasswordResetDB.expires_at > int(time.time()))
        .returning(PasswordResetDB.user_id)
    ).scalar_one_or_none()
    if claimed is None:
        db.rollback()
        return False
    user = db.get(UserDB, claimed)
    if user is None or not user.is_active or user.role != "STUDENT" or user.auth_provider != "local":
        db.commit()
        return False
    user.password_hash = hash_password(new_password)
    user.session_version = uuid.uuid4().hex
    db.commit()
    return True
