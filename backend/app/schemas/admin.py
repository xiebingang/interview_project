"""Admin user management and distributed log query schemas."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, EmailStr


class UserSummary(BaseModel):
    """User summary returned to Admin."""

    id: int
    email: EmailStr
    role: str
    is_active: bool
    auth_version: int
    created_at: datetime


class AdminUpdateUserRequest(BaseModel):
    """Admin update payload for user role or active status."""

    role: Literal["admin", "user", "viewer"] | None = None
    is_active: bool | None = None


class ServiceLogResponse(BaseModel):
    """Cross-service log entry returned by request_id lookup."""

    id: int
    event_uid: str
    timestamp: datetime
    request_id: str
    parent_request_id: str | None
    job_id: str | None
    service_name: str
    level: str
    method: str | None
    path: str | None
    status_code: int | None
    message: str
