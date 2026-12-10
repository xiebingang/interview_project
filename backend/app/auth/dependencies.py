"""FastAPI auth dependencies, Redis fail-closed validation, race-free cache population, and RBAC metadata."""

from dataclasses import dataclass
import json
import logging
from typing import Callable

from fastapi import Depends
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security import TokenPayload, decode_access_token
from app.db import get_db
from app.errors import AppError
from app.models.user import User, UserRole
from app.redis_client import get_redis

logger = logging.getLogger("app.auth")

USER_CACHE_TTL_SECONDS = 300
_bearer_scheme = HTTPBearer(auto_error=False)


@dataclass(frozen=True)
class AuthenticatedUser:
    """Authenticated user context attached to protected requests."""

    id: int
    role: str
    auth_version: int
    jti: str
    exp: int


def user_auth_cache_key(user_id: int) -> str:
    """Return the Redis key storing cached user auth state."""
    return f"auth:user:{user_id}"


def serialize_user_auth_state(user: User) -> str:
    """Serialize authoritative User auth fields for Redis cache storage."""
    return json.dumps(
        {
            "is_active": user.is_active,
            "role": str(user.role),
            "auth_version": int(user.auth_version),
        }
    )


def revoked_token_key(jti: str) -> str:
    """Return the Redis key marking a single JWT as revoked."""
    return f"auth:revoked:{jti}"


def public_endpoint(func: Callable) -> Callable:
    """Mark a route handler as intentionally public for RBAC coverage verification."""
    func._is_public = True  # type: ignore[attr-defined]
    return func


async def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer_scheme),
    db: AsyncSession = Depends(get_db),
) -> AuthenticatedUser:
    """Validate JWT and check Redis revocation + auth_version (fail-closed on Redis error)."""
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise AppError("UNAUTHORIZED", "Authentication required", status_code=401)

    token: TokenPayload = decode_access_token(credentials.credentials)
    redis = get_redis()

    try:
        pipe = redis.pipeline()
        pipe.exists(revoked_token_key(token.jti))
        pipe.get(user_auth_cache_key(token.user_id))
        is_revoked, cached_raw = await pipe.execute()
    except Exception as exc:
        # Fail closed: never trust potentially revoked tokens when Redis is unavailable
        logger.error("Redis auth check failed (fail-closed): %s", exc)
        raise AppError(
            "AUTH_STORE_UNAVAILABLE",
            "Authentication store unavailable",
            status_code=503,
        ) from exc

    if is_revoked:
        raise AppError("TOKEN_REVOKED", "Token has been revoked", status_code=401)

    if cached_raw is not None:
        state = json.loads(cached_raw)
    else:
        user = await db.scalar(select(User).where(User.id == token.user_id))
        if user is None:
            raise AppError("UNAUTHORIZED", "User not found", status_code=401)
        state = {
            "is_active": user.is_active,
            "role": str(user.role),
            "auth_version": int(user.auth_version),
        }
        try:
            # Use NX so a slow cache-miss reader never overwrites a newer Admin auth_version update
            await redis.set(
                user_auth_cache_key(token.user_id),
                json.dumps(state),
                ex=USER_CACHE_TTL_SECONDS,
                nx=True,
            )
            refreshed_raw = await redis.get(user_auth_cache_key(token.user_id))
            if refreshed_raw is not None:
                state = json.loads(refreshed_raw)
        except Exception as exc:
            logger.warning("Failed to populate auth cache for user %s: %s", token.user_id, exc)

    if not state["is_active"]:
        raise AppError("USER_INACTIVE", "User account is deactivated", status_code=401)

    if int(state["auth_version"]) != token.auth_version or state["role"] != token.role:
        raise AppError("TOKEN_SUPERSEDED", "Credentials are no longer valid", status_code=401)

    return AuthenticatedUser(
        id=token.user_id,
        role=state["role"],
        auth_version=int(state["auth_version"]),
        jti=token.jti,
        exp=token.exp,
    )


def require_roles(*allowed_roles: UserRole):
    """Build a FastAPI dependency enforcing RBAC roles and exposing route metadata."""
    allowed_set = {str(r) for r in allowed_roles}

    async def _role_guard(
        current_user: AuthenticatedUser = Depends(get_current_user),
    ) -> AuthenticatedUser:
        if current_user.role not in allowed_set:
            raise AppError("FORBIDDEN", "Insufficient permissions", status_code=403)
        return current_user

    # Attach metadata directly to the dependency callable so RBAC matrix tests inspect real routes
    _role_guard._required_roles = allowed_set  # type: ignore[attr-defined]
    return Depends(_role_guard)


def ensure_owner_or_admin(resource_owner_id: int, current_user: AuthenticatedUser) -> None:
    """Enforce resource-level ownership unless the caller is an Admin."""
    if current_user.role == UserRole.ADMIN:
        return
    if resource_owner_id != current_user.id:
        raise AppError("FORBIDDEN", "You do not own this resource", status_code=403)
