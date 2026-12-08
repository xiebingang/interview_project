"""Health check endpoint verifying PostgreSQL and Redis connectivity."""

from fastapi import APIRouter, Depends, Request
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.dependencies import public_endpoint
from app.config import get_settings
from app.db import get_db
from app.errors import AppError
from app.redis_client import get_redis

router = APIRouter(prefix="/api/v1", tags=["health"])


@router.get("/health")
@public_endpoint
async def health_check(
    request: Request,
    db: AsyncSession = Depends(get_db),
) -> dict[str, str]:
    """Verify database and Redis connections and return replica identity."""
    settings = get_settings()
    try:
        await db.execute(text("SELECT 1"))
    except Exception as exc:
        raise AppError(
            code="DB_UNAVAILABLE",
            message="PostgreSQL health check failed",
            status_code=503,
        ) from exc

    try:
        redis = get_redis()
        await redis.ping()
    except Exception as exc:
        raise AppError(
            code="REDIS_UNAVAILABLE",
            message="Redis health check failed",
            status_code=503,
        ) from exc

    return {
        "status": "ok",
        "replica_id": settings.replica_id,
        "request_id": getattr(request.state, "request_id", ""),
    }
