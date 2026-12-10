"""Admin endpoints for user role/status management and cross-service log lookup."""

import json
import logging

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    AuthenticatedUser,
    USER_CACHE_TTL_SECONDS,
    require_roles,
    serialize_user_auth_state,
    user_auth_cache_key,
)
from app.db import get_db
from app.errors import AppError
from app.models.outbox import OutboxEvent, OutboxStatus
from app.models.service_log import ServiceLog
from app.models.user import User, UserRole
from app.redis_client import get_redis
from app.schemas.admin import AdminUpdateUserRequest, ServiceLogResponse, UserSummary
from app.services.realtime import WS_AUTH_REVOKE_CHANNEL

logger = logging.getLogger("app.admin.router")

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])


@router.get("/users", response_model=list[UserSummary])
async def list_users(
    _admin: AuthenticatedUser = require_roles(UserRole.ADMIN),
    db: AsyncSession = Depends(get_db),
) -> list[UserSummary]:
    """List all users ordered by ID (Admin only)."""
    users = (await db.scalars(select(User).order_by(User.id.asc()))).all()
    return [
        UserSummary(
            id=u.id,
            email=u.email,
            role=u.role,
            is_active=u.is_active,
            auth_version=u.auth_version,
            created_at=u.created_at,
        )
        for u in users
    ]


@router.patch("/users/{user_id}", response_model=UserSummary)
async def update_user(
    user_id: int,
    payload: AdminUpdateUserRequest,
    admin: AuthenticatedUser = require_roles(UserRole.ADMIN),
    db: AsyncSession = Depends(get_db),
) -> UserSummary:
    """Update user role/active status, bump auth_version, and invalidate Redis cache."""
    target = await db.scalar(select(User).where(User.id == user_id).with_for_update())
    if target is None:
        raise AppError("USER_NOT_FOUND", "User not found", status_code=404)

    new_role = payload.role if payload.role is not None else target.role
    new_active = payload.is_active if payload.is_active is not None else target.is_active

    # Prevent self-lockout or self-demotion
    if target.id == admin.id and (not new_active or new_role != UserRole.ADMIN):
        raise AppError(
            "SELF_MODIFICATION_FORBIDDEN",
            "Admins cannot deactivate or demote themselves",
            status_code=409,
        )

    # Protect the last remaining active Admin in the system
    if target.role == UserRole.ADMIN and target.is_active and (
        not new_active or new_role != UserRole.ADMIN
    ):
        active_admins = (
            await db.scalars(
                select(User.id)
                .where(User.role == UserRole.ADMIN, User.is_active.is_(True))
                .with_for_update()
            )
        ).all()
        if len(active_admins) <= 1:
            raise AppError(
                "LAST_ADMIN_PROTECTED",
                "Cannot deactivate or demote the last active Admin",
                status_code=409,
            )

    changed = (new_role != target.role) or (new_active != target.is_active)
    target.role = new_role
    target.is_active = new_active
    if changed:
        target.auth_version += 1
        # Transactional outbox guarantees eventual Redis invalidation even on crash
        db.add(
            OutboxEvent(
                event_type="USER_AUTH_UPDATED",
                aggregate_id=str(target.id),
                payload={"user_id": target.id, "auth_version": target.auth_version},
                status=OutboxStatus.PENDING,
            )
        )

    await db.commit()
    await db.refresh(target)

    if changed:
        try:
            redis = get_redis()
            # Delete then write fresh auth_version so concurrent SET NX cache misses cannot poison Redis
            await redis.delete(user_auth_cache_key(target.id))
            await redis.set(
                user_auth_cache_key(target.id),
                serialize_user_auth_state(target),
                ex=USER_CACHE_TTL_SECONDS,
            )
            await redis.publish(
                WS_AUTH_REVOKE_CHANNEL,
                json.dumps({"user_id": target.id}),
            )
        except Exception as exc:
            logger.error(
                "Sync Redis invalidation failed for user %s (outbox will retry): %s",
                target.id,
                exc,
            )

    return UserSummary(
        id=target.id,
        email=target.email,
        role=target.role,
        is_active=target.is_active,
        auth_version=target.auth_version,
        created_at=target.created_at,
    )


@router.get("/logs", response_model=list[ServiceLogResponse])
async def query_logs(
    request_id: str = Query(..., min_length=1, description="Trace request_id across services"),
    limit: int = Query(100, ge=1, le=500),
    _admin: AuthenticatedUser = require_roles(UserRole.ADMIN),
    db: AsyncSession = Depends(get_db),
) -> list[ServiceLogResponse]:
    """Query persisted logs across all services for a specific request_id."""
    rows = (
        await db.scalars(
            select(ServiceLog)
            .where(ServiceLog.request_id == request_id)
            .order_by(ServiceLog.timestamp.asc(), ServiceLog.id.asc())
            .limit(limit)
        )
    ).all()
    return [
        ServiceLogResponse(
            id=r.id,
            event_uid=r.event_uid,
            timestamp=r.timestamp,
            request_id=r.request_id,
            parent_request_id=r.parent_request_id,
            job_id=r.job_id,
            service_name=r.service_name,
            level=r.level,
            method=r.method,
            path=r.path,
            status_code=r.status_code,
            message=r.message,
        )
        for r in rows
    ]
