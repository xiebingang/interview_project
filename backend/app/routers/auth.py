"""Authentication endpoints: register, login (rate-limited), idempotent logout, and profile."""

from datetime import datetime, timezone
import json
import logging

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import (
    AuthenticatedUser,
    USER_CACHE_TTL_SECONDS,
    public_endpoint,
    require_roles,
    revoked_token_key,
    user_auth_cache_key,
)
from app.auth.security import create_access_token, hash_password, verify_password
from app.db import get_db
from app.errors import AppError
from app.models.user import User, UserRole
from app.redis_client import get_redis
from app.schemas.auth import LoginRequest, RegisterRequest, TokenResponse, UserMeResponse
from app.services.realtime import WS_AUTH_REVOKE_CHANNEL

logger = logging.getLogger("app.auth.router")

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])

LOGIN_RATE_LIMIT_MAX = 20
LOGIN_RATE_LIMIT_WINDOW_SECONDS = 60


@router.post("/register", response_model=UserMeResponse, status_code=201)
@public_endpoint
async def register(
    payload: RegisterRequest,
    db: AsyncSession = Depends(get_db),
) -> UserMeResponse:
    """Register a new account; role is always fixed to User on the server."""
    existing = await db.scalar(select(User).where(User.email == payload.email))
    if existing is not None:
        raise AppError("EMAIL_EXISTS", "Email is already registered", status_code=409)

    user = User(
        email=payload.email,
        password_hash=hash_password(payload.password),
        role=UserRole.USER,
        is_active=True,
        auth_version=1,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)

    return UserMeResponse(
        id=user.id,
        email=user.email,
        role=user.role,
        is_active=user.is_active,
    )


@router.post("/login", response_model=TokenResponse)
@public_endpoint
async def login(
    payload: LoginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    """Authenticate user with rate limiting and return a signed JWT."""
    redis = get_redis()
    client_ip = request.client.host if request.client else "unknown"
    rate_key = f"ratelimit:login:{client_ip}:{payload.email}"

    try:
        attempts = await redis.incr(rate_key)
        if attempts == 1:
            await redis.expire(rate_key, LOGIN_RATE_LIMIT_WINDOW_SECONDS)
        if attempts > LOGIN_RATE_LIMIT_MAX:
            raise AppError(
                "RATE_LIMITED",
                "Too many login attempts; please try again later",
                status_code=429,
            )
    except AppError:
        raise
    except Exception as exc:
        logger.warning("Login rate-limit Redis check skipped: %s", exc)

    user = await db.scalar(select(User).where(User.email == payload.email))
    # Return identical error for missing account and bad password to prevent enumeration
    if user is None or not verify_password(payload.password, user.password_hash):
        raise AppError("INVALID_CREDENTIALS", "Invalid email or password", status_code=401)

    if not user.is_active:
        raise AppError("USER_INACTIVE", "User account is deactivated", status_code=401)

    token, _jti, expires_in = create_access_token(
        user_id=user.id,
        role=user.role,
        auth_version=user.auth_version,
    )

    try:
        await redis.delete(rate_key)
        await redis.set(
            user_auth_cache_key(user.id),
            json.dumps(
                {
                    "is_active": user.is_active,
                    "role": user.role,
                    "auth_version": user.auth_version,
                }
            ),
            ex=USER_CACHE_TTL_SECONDS,
        )
    except Exception as exc:
        logger.warning("Failed to warm auth cache on login: %s", exc)

    return TokenResponse(access_token=token, expires_in=expires_in)


@router.post("/logout", status_code=204)
async def logout(
    current_user: AuthenticatedUser = require_roles(
        UserRole.ADMIN, UserRole.USER, UserRole.VIEWER
    ),
) -> Response:
    """Idempotently revoke the current JWT immediately via Redis blacklist."""
    redis = get_redis()
    now_ts = int(datetime.now(timezone.utc).timestamp())
    remaining_ttl = max(1, current_user.exp - now_ts)
    try:
        await redis.set(revoked_token_key(current_user.jti), "1", ex=remaining_ttl)
        await redis.publish(
            WS_AUTH_REVOKE_CHANNEL,
            json.dumps({"jti": current_user.jti, "user_id": current_user.id}),
        )
    except Exception as exc:
        logger.error("Failed to persist logout revocation in Redis: %s", exc)
        raise AppError(
            "AUTH_STORE_UNAVAILABLE",
            "Authentication store unavailable",
            status_code=503,
        ) from exc
    return Response(status_code=204)


@router.get("/me", response_model=UserMeResponse)
async def get_me(
    current_user: AuthenticatedUser = require_roles(
        UserRole.ADMIN, UserRole.USER, UserRole.VIEWER
    ),
    db: AsyncSession = Depends(get_db),
) -> UserMeResponse:
    """Return the authenticated user's current profile."""
    user = await db.scalar(select(User).where(User.id == current_user.id))
    if user is None:
        raise AppError("USER_NOT_FOUND", "User not found", status_code=404)
    return UserMeResponse(
        id=user.id,
        email=user.email,
        role=user.role,
        is_active=user.is_active,
    )
