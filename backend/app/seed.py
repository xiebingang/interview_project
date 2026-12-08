"""Idempotent startup seeding for default Admin, User, and Viewer accounts."""

import logging

import bcrypt
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.models.user import User, UserRole

logger = logging.getLogger("app.seed")

# Arbitrary fixed lock key so only one replica seeds at a time
SEED_ADVISORY_LOCK_ID = 918273645


def hash_password(plain_password: str) -> str:
    """Hash a plaintext password using bcrypt."""
    return bcrypt.hashpw(plain_password.encode("utf-8"), bcrypt.gensalt()).decode("utf-8")


async def seed_default_users(session: AsyncSession) -> None:
    """Ensure Admin, User, and Viewer test accounts exist."""
    settings = get_settings()
    await session.execute(text("SELECT pg_advisory_xact_lock(:lock_id)"), {"lock_id": SEED_ADVISORY_LOCK_ID})

    defaults = [
        (settings.seed_admin_email, settings.seed_admin_password, UserRole.ADMIN),
        (settings.seed_user_email, settings.seed_user_password, UserRole.USER),
        (settings.seed_viewer_email, settings.seed_viewer_password, UserRole.VIEWER),
    ]

    for email, password, role in defaults:
        existing = await session.scalar(select(User).where(User.email == email))
        if existing is None:
            session.add(
                User(
                    email=email,
                    password_hash=hash_password(password),
                    role=role,
                    is_active=True,
                )
            )
            logger.info("Seeded default %s account: %s", role, email)

    await session.commit()
