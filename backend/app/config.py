"""Application configuration loaded from environment variables."""

from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Typed application settings with safe development defaults."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    app_env: str = "development"
    log_level: str = "INFO"
    replica_id: str = "api-1"

    database_url: str = "postgresql+asyncpg://ticketing:ticketing_pass@postgres:5432/ticketing_db"
    redis_url: str = "redis://redis:6379/0"

    jwt_secret: str = "dev-secret-change-me-in-production"
    jwt_algorithm: str = "HS256"
    jwt_expire_minutes: int = 60

    seat_lock_ttl_seconds: int = 600
    max_tickets_per_user_per_event: int = 4
    service_fee_rate: float = 0.05

    worker_poll_interval_seconds: float = 1.0
    metrics_flush_interval_seconds: float = 1.0
    ws_client_queue_size: int = 100
    import_upload_dir: str = "/tmp/imports"
    import_max_file_bytes: int = 20 * 1024 * 1024
    import_max_rows: int = 100_000

    payment_service_url: str = "http://mock-payment:8001"
    payment_webhook_secret: str = "dev-webhook-secret"

    seed_admin_email: str = "admin@example.com"
    seed_admin_password: str = "Admin1234!"
    seed_user_email: str = "user@example.com"
    seed_user_password: str = "User1234!"
    seed_viewer_email: str = "viewer@example.com"
    seed_viewer_password: str = "Viewer1234!"


@lru_cache
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
