"""Systematic RBAC route coverage and permission matrix verification (Q5.3)."""

import uuid

from fastapi.routing import APIRoute
from httpx import AsyncClient
import pytest

from app.auth.dependencies import AuthenticatedUser, ensure_owner_or_admin
from app.config import get_settings
from app.errors import AppError
from app.main import app
from app.models.user import UserRole

pytestmark = pytest.mark.phase1


def _extract_required_roles(route: APIRoute) -> tuple[bool, set[str]]:
    """Inspect route endpoint and dependency graph for public or role metadata."""
    is_public = getattr(route.endpoint, "_is_public", False)
    roles: set[str] = set()
    for dep in route.dependant.dependencies:
        req = getattr(dep.call, "_required_roles", None)
        if req is not None:
            roles.update(req)
    return is_public, roles


def test_all_api_routes_declare_explicit_auth_policy() -> None:
    """Fail if any /api/v1 route lacks either @public_endpoint or require_roles(...)."""
    undeclared: list[str] = []
    for route in app.routes:
        if isinstance(route, APIRoute) and route.path.startswith("/api/v1"):
            is_public, roles = _extract_required_roles(route)
            if not is_public and not roles:
                undeclared.append(f"{','.join(route.methods)} {route.path}")
    assert not undeclared, f"Routes missing auth policy metadata: {undeclared}"


@pytest.mark.asyncio
async def test_rbac_matrix_across_all_protected_endpoints(client: AsyncClient) -> None:
    """Verify 401 (anon), 403 (forbidden role), and non-500 valid behavior for allowed roles."""
    settings = get_settings()

    async def login(email: str, password: str) -> str:
        r = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
        assert r.status_code == 200
        return r.json()["access_token"]

    tokens = {
        UserRole.ADMIN: await login(settings.seed_admin_email, settings.seed_admin_password),
        UserRole.USER: await login(settings.seed_user_email, settings.seed_user_password),
        UserRole.VIEWER: await login(settings.seed_viewer_email, settings.seed_viewer_password),
    }

    # Create a throwaway user for PATCH /admin/users/{user_id}
    throwaway = await client.post(
        "/api/v1/auth/register",
        json={"email": f"rbac-{uuid.uuid4().hex[:8]}@example.com", "password": "Password123!"},
    )
    target_user_id = throwaway.json()["id"]

    # Valid sample inputs per endpoint so allowed roles reach real business logic (never 500)
    endpoint_cases = {
        ("POST", "/api/v1/auth/logout"): {"expected_ok": 204},
        ("GET", "/api/v1/auth/me"): {"expected_ok": 200},
        ("GET", "/api/v1/admin/users"): {"expected_ok": 200},
        ("PATCH", "/api/v1/admin/users/{user_id}"): {
            "path": f"/api/v1/admin/users/{target_user_id}",
            "json": {"role": "viewer"},
            "expected_ok": 200,
        },
        ("GET", "/api/v1/admin/logs"): {
            "path": "/api/v1/admin/logs?request_id=sample",
            "expected_ok": 200,
        },
    }

    for route in app.routes:
        if not isinstance(route, APIRoute) or not route.path.startswith("/api/v1"):
            continue
        is_public, allowed_roles = _extract_required_roles(route)
        if is_public:
            continue

        for method in route.methods:
            if method in ("HEAD", "OPTIONS"):
                continue
            case = endpoint_cases.get((method, route.path))
            assert case is not None, f"Missing RBAC test case for {method} {route.path}"
            path = case.get("path", route.path)
            payload = case.get("json")

            # 1. Anonymous caller -> 401
            anon_resp = await client.request(method, path, json=payload)
            assert anon_resp.status_code == 401, f"{method} {path} allowed anonymous"

            # 2. Disallowed roles -> 403; Allowed roles -> exact expected status
            for role in (UserRole.ADMIN, UserRole.USER, UserRole.VIEWER):
                # Re-login before logout test if needed so token remains valid for later routes
                tok = tokens[role]
                if (method, route.path) == ("POST", "/api/v1/auth/logout"):
                    cred_map = {
                        UserRole.ADMIN: (settings.seed_admin_email, settings.seed_admin_password),
                        UserRole.USER: (settings.seed_user_email, settings.seed_user_password),
                        UserRole.VIEWER: (
                            settings.seed_viewer_email,
                            settings.seed_viewer_password,
                        ),
                    }
                    tok = await login(*cred_map[role])

                resp = await client.request(
                    method,
                    path,
                    json=payload,
                    headers={"Authorization": f"Bearer {tok}"},
                )
                if str(role) not in allowed_roles:
                    assert resp.status_code == 403, f"{role} should get 403 on {method} {path}"
                else:
                    assert resp.status_code == case["expected_ok"], (
                        f"{role} got {resp.status_code} on {method} {path}: {resp.text}"
                    )


def test_resource_ownership_guard() -> None:
    """Verify resource-level ownership helper blocks non-owners but allows owners & Admins."""
    owner = AuthenticatedUser(id=10, role=UserRole.USER, auth_version=1, jti="a", exp=9999999999)
    other = AuthenticatedUser(id=20, role=UserRole.USER, auth_version=1, jti="b", exp=9999999999)
    admin = AuthenticatedUser(id=1, role=UserRole.ADMIN, auth_version=1, jti="c", exp=9999999999)

    ensure_owner_or_admin(10, owner)
    ensure_owner_or_admin(10, admin)
    with pytest.raises(AppError) as exc:
        ensure_owner_or_admin(10, other)
    assert exc.value.status_code == 403
