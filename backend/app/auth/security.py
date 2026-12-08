"""Argon2id password hashing and strict JWT token utilities."""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import uuid

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
import bcrypt
import jwt

from app.config import get_settings
from app.errors import AppError

JWT_ISSUER = "ticketing-api"
JWT_AUDIENCE = "ticketing-client"

_argon2_hasher = PasswordHasher()


@dataclass(frozen=True)
class TokenPayload:
    """Validated JWT claims extracted from an access token."""

    user_id: int
    role: str
    auth_version: int
    jti: str
    exp: int


def hash_password(plain_password: str) -> str:
    """Hash a password using Argon2id."""
    return _argon2_hasher.hash(plain_password)


def verify_password(plain_password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against an Argon2id (or legacy bcrypt) hash."""
    if stored_hash.startswith("$2"):
        return bcrypt.checkpw(plain_password.encode("utf-8"), stored_hash.encode("utf-8"))
    try:
        return _argon2_hasher.verify(stored_hash, plain_password)
    except VerifyMismatchError:
        return False


def create_access_token(user_id: int, role: str, auth_version: int) -> tuple[str, str, int]:
    """Create a signed JWT and return (token, jti, expires_in_seconds)."""
    settings = get_settings()
    now = datetime.now(timezone.utc)
    expires_delta = timedelta(minutes=settings.jwt_expire_minutes)
    exp_dt = now + expires_delta
    jti = str(uuid.uuid4())

    payload = {
        "sub": str(user_id),
        "role": role,
        "auth_version": auth_version,
        "jti": jti,
        "iss": JWT_ISSUER,
        "aud": JWT_AUDIENCE,
        "iat": int(now.timestamp()),
        "exp": int(exp_dt.timestamp()),
    }
    token = jwt.encode(payload, settings.jwt_secret, algorithm=settings.jwt_algorithm)
    return token, jti, int(expires_delta.total_seconds())


def decode_access_token(token: str) -> TokenPayload:
    """Decode and strictly validate JWT signature, algorithm, issuer, audience, and expiry."""
    settings = get_settings()
    try:
        data = jwt.decode(
            token,
            settings.jwt_secret,
            algorithms=[settings.jwt_algorithm],
            issuer=JWT_ISSUER,
            audience=JWT_AUDIENCE,
            options={"require": ["sub", "role", "auth_version", "jti", "exp", "iss", "aud"]},
        )
        return TokenPayload(
            user_id=int(data["sub"]),
            role=str(data["role"]),
            auth_version=int(data["auth_version"]),
            jti=str(data["jti"]),
            exp=int(data["exp"]),
        )
    except jwt.ExpiredSignatureError as exc:
        raise AppError("TOKEN_EXPIRED", "Access token has expired", status_code=401) from exc
    except (jwt.InvalidTokenError, KeyError, ValueError) as exc:
        raise AppError("INVALID_TOKEN", "Invalid access token", status_code=401) from exc
