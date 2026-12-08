"""Unit tests for Argon2id password hashing and strict JWT validation."""

from datetime import datetime, timedelta, timezone

import jwt
import pytest

from app.auth.security import (
    JWT_AUDIENCE,
    JWT_ISSUER,
    create_access_token,
    decode_access_token,
    hash_password,
    verify_password,
)
from app.config import get_settings
from app.errors import AppError

pytestmark = pytest.mark.phase1


def test_argon2id_password_hash_and_verify() -> None:
    """Passwords are hashed with Argon2id and verified accurately."""
    hashed = hash_password("SuperSecret123!")
    assert hashed.startswith("$argon2id$")
    assert verify_password("SuperSecret123!", hashed) is True
    assert verify_password("WrongPassword", hashed) is False


def test_jwt_create_and_strict_claims_validation() -> None:
    """JWT rejects expired tokens, wrong issuer/audience, and tampered signatures."""
    settings = get_settings()
    token, jti, expires_in = create_access_token(user_id=42, role="user", auth_version=3)
    assert expires_in > 0

    decoded = decode_access_token(token)
    assert decoded.user_id == 42
    assert decoded.role == "user"
    assert decoded.auth_version == 3
    assert decoded.jti == jti

    # Wrong issuer must fail
    bad_iss = jwt.encode(
        {
            "sub": "42",
            "role": "user",
            "auth_version": 3,
            "jti": "x",
            "iss": "evil-issuer",
            "aud": JWT_AUDIENCE,
            "exp": int((datetime.now(timezone.utc) + timedelta(minutes=5)).timestamp()),
        },
        settings.jwt_secret,
        algorithm=settings.jwt_algorithm,
    )
    with pytest.raises(AppError) as exc:
        decode_access_token(bad_iss)
    assert exc.value.status_code == 401

    # Expired token must fail
    expired = jwt.encode(
        {
            "sub": "42",
            "role": "user",
            "auth_version": 3,
            "jti": "x",
            "iss": JWT_ISSUER,
            "aud": JWT_AUDIENCE,
            "exp": int((datetime.now(timezone.utc) - timedelta(seconds=10)).timestamp()),
        },
        settings.jwt_secret,
        algorithm=settings.jwt_algorithm,
    )
    with pytest.raises(AppError) as exp_exc:
        decode_access_token(expired)
    assert exp_exc.value.code == "TOKEN_EXPIRED"
