"""User data models and authentication request/response schemas."""

import re
from enum import Enum
from typing import Optional
from pydantic import BaseModel, Field, field_validator


class UserRole(str, Enum):
    """Supported system user roles."""
    STUDENT = "STUDENT"
    ADMIN = "ADMIN"


class EmailRequest(BaseModel):
    email: str = Field(max_length=255)

    @field_validator("email")
    @classmethod
    def validate_email(cls, value: str) -> str:
        value = value.strip().lower()
        if not re.fullmatch(r"[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+", value) or any(ord(char) < 32 for char in value):
            raise ValueError("Enter a valid email address")
        return value


class UserRegisterRequest(EmailRequest):
    """Schema for student self-registration."""
    name: str = Field(..., min_length=2, max_length=128, description="Student's full name")
    password: str = Field(..., min_length=12, max_length=72, description="Account password (min 12 characters)")
    confirm_password: str = Field(..., min_length=12, max_length=72, description="Password confirmation")


    @field_validator("name", mode="before")
    @classmethod
    def trim_name(cls, value):
        return value.strip() if isinstance(value, str) else value

    @field_validator("password", "confirm_password")
    @classmethod
    def validate_password_size(cls, value: str) -> str:
        if len(value.encode("utf-8")) > 72 or not value.strip():
            raise ValueError("Password must contain text and fit within 72 UTF-8 bytes")
        return value


class UserLoginRequest(EmailRequest):
    """Schema for user credentials login."""
    password: str = Field(..., min_length=1, max_length=72, description="Account password")


class GoogleLoginRequest(BaseModel):
    """Schema for Google OAuth / Sign-in verification."""
    credential: str = Field(min_length=1, max_length=8192)


class ForgotPasswordRequest(EmailRequest):
    """Schema for password recovery request."""


class ResetPasswordRequest(BaseModel):
    token: str = Field(min_length=43, max_length=43, pattern=r"^[A-Za-z0-9_-]+$")
    password: str = Field(min_length=12, max_length=72)
    confirm_password: str = Field(min_length=12, max_length=72)

    @field_validator("password", "confirm_password")
    @classmethod
    def validate_password_size(cls, value: str) -> str:
        return UserRegisterRequest.validate_password_size(value)


class UserResponse(BaseModel):
    """Public user profile response (password hash strictly omitted)."""
    id: str
    email: str
    role: str
    name: Optional[str] = None
    is_active: bool = True
    auth_provider: str = "local"
    is_onboarded: bool = False
    created_at: Optional[str] = None


class TokenResponse(BaseModel):
    """JWT Token response returned upon successful authentication."""
    access_token: str
    token_type: str = "bearer"
    user: UserResponse
    is_new_user: bool = False
    redirect_url: str = "/"
