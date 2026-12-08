"""Structured logging setup with replica context."""

import logging

from app.config import get_settings


def configure_logging() -> None:
    """Configure root logger format including replica identifier."""
    settings = get_settings()
    level = getattr(logging, settings.log_level.upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format=f"%(asctime)s [%(levelname)s] [{settings.replica_id}] %(name)s: %(message)s",
    )
