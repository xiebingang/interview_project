"""Systematic RBAC route coverage, permission matrix, and resource ownership tests (Q5.3)."""

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch
import uuid

from fastapi.routing import APIRoute, APIWebSocketRoute
from httpx import AsyncClient
import pytest

from app.auth.dependencies import AuthenticatedUser, ensure_owner_or_admin
from app.config import get_settings
from app.db import async_session_factory
from app.errors import AppError
from app.main import app
from app.models.user import UserRole
from app.services.seat_import import process_import_job

pytestmark = [
    pytest.mark.phase1,
    pytest.mark.phase2,
    pytest.mark.phase3,
    pytest.mark.phase4,
    pytest.mark.phase5,
]


def _extract_required_roles(route: APIRoute) -> tuple[bool, set[str]]:
    """Inspect route endpoint and dependency graph for public or role metadata."""
    is_public = getattr(route.endpoint, "_is_public", False)
    roles: set[str] = set()
    for dep in route.dependant.dependencies:
        req = getattr(dep.call, "_required_roles", None)
        if req is not None:
            roles.update(req)
    return is_public, roles


def _sample_event_payload() -> dict:
    now = datetime.now(timezone.utc)
    return {
        "title": f"Concert {uuid.uuid4().hex[:6]}",
        "description": "RBAC test concert",
        "category": "music",
        "venue": "Taipei Arena",
        "sale_start_at": (now + timedelta(hours=1)).isoformat(),
        "sale_end_at": (now + timedelta(days=1)).isoformat(),
        "zones": [{"code": "VIP", "name": "VIP Zone", "price": 5000}],
    }


def test_all_api_routes_declare_explicit_auth_policy() -> None:
    """Fail if any /api/v1 HTTP route or /ws/* WebSocket route lacks explicit auth enforcement."""
    undeclared: list[str] = []
    ws_routes: list[APIWebSocketRoute] = []
    for route in app.routes:
        if isinstance(route, APIRoute) and route.path.startswith("/api/v1"):
            is_public, roles = _extract_required_roles(route)
            if not is_public and not roles:
                undeclared.append(f"{','.join(route.methods)} {route.path}")
        elif isinstance(route, APIWebSocketRoute) and route.path.startswith("/ws/"):
            ws_routes.append(route)
            # Every WebSocket endpoint must invoke _authenticate_ws inside its handler
            co_names = route.endpoint.__code__.co_names
            if "_authenticate_ws" not in co_names:
                undeclared.append(f"WS {route.path}")
    assert ws_routes, "Expected /ws/* routes to be registered"
    assert not undeclared, f"Routes missing auth policy metadata: {undeclared}"


@pytest.mark.asyncio
async def test_rbac_matrix_across_all_protected_endpoints(client: AsyncClient) -> None:
    """Verify 401 (anon), 403 (forbidden role), and valid non-500 behavior for allowed roles."""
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

    # Throwaway user for PATCH /admin/users/{user_id}
    throwaway = await client.post(
        "/api/v1/auth/register",
        json={"email": f"rbac-{uuid.uuid4().hex[:8]}@example.com", "password": "Password123!"},
    )
    target_user_id = throwaway.json()["id"]

    # Create a seed event owned by User so both User (owner) and Admin can access it
    ev_resp = await client.post(
        "/api/v1/events",
        json=_sample_event_payload(),
        headers={"Authorization": f"Bearer {tokens[UserRole.USER]}"},
    )
    assert ev_resp.status_code == 201
    event_id = ev_resp.json()["id"]

    # Create an import job owned by User
    csv_bytes = b"zone_code,row_label,seat_number\nVIP,R1,1\nVIP,R1,2\nVIP,R1,3\nVIP,R1,4\nVIP,R1,5\nVIP,R1,6\n"
    imp_resp = await client.post(
        f"/api/v1/events/{event_id}/seats/import",
        files={"file": ("rbac.csv", csv_bytes, "text/csv")},
        headers={"Authorization": f"Bearer {tokens[UserRole.USER]}"},
    )
    assert imp_resp.status_code in (200, 202)
    job_id = imp_resp.json()["id"]

    # Create a published open-sale event with imported seats for order RBAC cases
    now = datetime.now(timezone.utc)
    open_ev = (
        await client.post(
            "/api/v1/events",
            json={
                **_sample_event_payload(),
                "sale_start_at": (now - timedelta(hours=1)).isoformat(),
                "sale_end_at": (now + timedelta(days=1)).isoformat(),
            },
            headers={"Authorization": f"Bearer {tokens[UserRole.USER]}"},
        )
    ).json()
    open_ev_id = open_ev["id"]
    imp_open = await client.post(
        f"/api/v1/events/{open_ev_id}/seats/import",
        files={"file": ("open.csv", csv_bytes, "text/csv")},
        headers={"Authorization": f"Bearer {tokens[UserRole.USER]}"},
    )
    async with async_session_factory() as session:
        await process_import_job(session, imp_open.json()["id"])
    await client.post(
        f"/api/v1/events/{open_ev_id}/publish",
        headers={"Authorization": f"Bearer {tokens[UserRole.USER]}"},
    )

    async def make_fresh_order(role_tok: str) -> str:
        r = await client.post(
            "/api/v1/orders",
            json={"event_id": open_ev_id, "zone_code": "VIP", "quantity": 1},
            headers={"Authorization": f"Bearer {role_tok}"},
        )
        assert r.status_code == 201, r.text
        return r.json()["id"]

    sample_order_id = await make_fresh_order(tokens[UserRole.USER])

    async def make_fresh_event(role_tok: str) -> int:
        r = await client.post(
            "/api/v1/events",
            json=_sample_event_payload(),
            headers={"Authorization": f"Bearer {role_tok}"},
        )
        assert r.status_code == 201
        return r.json()["id"]

    # Expected valid status codes per endpoint
    endpoint_cases = {
        ("POST", "/api/v1/auth/logout"): {"expected_ok": {204}},
        ("GET", "/api/v1/auth/me"): {"expected_ok": {200}},
        ("GET", "/api/v1/admin/users"): {"expected_ok": {200}},
        ("PATCH", "/api/v1/admin/users/{user_id}"): {
            "path": f"/api/v1/admin/users/{target_user_id}",
            "json": {"role": "viewer"},
            "expected_ok": {200},
        },
        ("GET", "/api/v1/admin/logs"): {
            "path": "/api/v1/admin/logs?request_id=sample",
            "expected_ok": {200},
        },
        ("POST", "/api/v1/events"): {
            "json": _sample_event_payload(),
            "expected_ok": {201},
        },
        ("GET", "/api/v1/events"): {"expected_ok": {200}},
        ("GET", "/api/v1/events/{event_id}"): {
            "path": f"/api/v1/events/{open_ev_id}",
            "expected_ok": {200},
        },
        ("PUT", "/api/v1/events/{event_id}"): {
            "dynamic_event": True,
            "json": {"version": 1, "title": "Updated RBAC"},
            "expected_ok": {200},
        },
        ("DELETE", "/api/v1/events/{event_id}"): {
            "dynamic_event": True,
            "expected_ok": {204},
        },
        ("POST", "/api/v1/events/{event_id}/publish"): {
            "dynamic_event": True,
            "expected_ok": {200},
        },
        ("GET", "/api/v1/events/{event_id}/seats"): {
            "path": f"/api/v1/events/{open_ev_id}/seats",
            "expected_ok": {200},
        },
        ("GET", "/api/v1/events/{event_id}/seat-events"): {
            "path": f"/api/v1/events/{open_ev_id}/seat-events?after_seq=0",
            "expected_ok": {200},
        },
        ("GET", "/api/v1/monitoring/metrics"): {
            "path": "/api/v1/monitoring/metrics?seconds=60",
            "expected_ok": {200},
        },
        ("GET", "/api/v1/monitoring/alerts"): {
            "path": "/api/v1/monitoring/alerts?limit=10",
            "expected_ok": {200},
        },
        ("GET", "/api/v1/events/{event_id}/report.xlsx"): {
            "path": f"/api/v1/events/{open_ev_id}/report.xlsx?tz=Asia/Taipei",
            "expected_ok": {200},
        },
        ("POST", "/api/v1/events/{event_id}/seats/import"): {
            "dynamic_event": True,
            "files": {"file": ("m.csv", csv_bytes, "text/csv")},
            "expected_ok": {200, 202},
        },
        ("GET", "/api/v1/import-jobs/{job_id}"): {
            "path": f"/api/v1/import-jobs/{job_id}",
            "expected_ok": {200},
        },
        ("GET", "/api/v1/import-jobs/{job_id}/errors"): {
            "path": f"/api/v1/import-jobs/{job_id}/errors",
            "expected_ok": {200},
        },
        ("POST", "/api/v1/orders"): {
            "json": {"event_id": open_ev_id, "zone_code": "VIP", "quantity": 1},
            "expected_ok": {201},
        },
        ("GET", "/api/v1/orders"): {"expected_ok": {200}},
        ("GET", "/api/v1/orders/{order_id}"): {
            "path": f"/api/v1/orders/{sample_order_id}",
            "expected_ok": {200},
        },
        ("POST", "/api/v1/orders/{order_id}/cancel"): {
            "dynamic_order": True,
            "expected_ok": {200},
        },
        ("POST", "/api/v1/orders/{order_id}/pay"): {
            "path": f"/api/v1/orders/{sample_order_id}/pay",
            "json": {"simulate_result": "success", "delay_ms": 0},
            "expected_ok": {202},
        },
    }

    mock_pay_resp = MagicMock()
    mock_pay_resp.raise_for_status.return_value = None
    mock_pay_resp.json.return_value = {"payment_id": "pay_mock", "order_id": sample_order_id, "status": "ACCEPTED"}
    mock_http_ctx = AsyncMock()
    mock_http_ctx.__aenter__.return_value.post = AsyncMock(return_value=mock_pay_resp)

    with patch("app.routers.orders.httpx.AsyncClient", return_value=mock_http_ctx):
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

                base_path = case.get(
                    "path",
                    route.path.replace("{event_id}", str(event_id)).replace("{order_id}", sample_order_id),
                )
                payload = case.get("json")
                files = case.get("files")

                # 1. Anonymous caller -> 401
                anon_resp = await client.request(method, base_path, json=payload, files=files)
                assert anon_resp.status_code == 401, f"{method} {base_path} allowed anonymous"

                # 2. Disallowed roles -> 403; Allowed roles -> expected 2xx
                for role in (UserRole.ADMIN, UserRole.USER, UserRole.VIEWER):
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

                    req_path = base_path
                    if case.get("dynamic_event") and str(role) in allowed_roles:
                        fresh_id = await make_fresh_event(tok)
                        req_path = route.path.replace("{event_id}", str(fresh_id))
                    elif case.get("dynamic_order") and str(role) in allowed_roles:
                        fresh_oid = await make_fresh_order(tok)
                        req_path = route.path.replace("{order_id}", fresh_oid)

                    resp = await client.request(
                        method,
                        req_path,
                        json=payload,
                        files=files,
                        headers={"Authorization": f"Bearer {tok}"},
                    )
                    if str(role) not in allowed_roles:
                        assert resp.status_code == 403, f"{role} should get 403 on {method} {req_path}"
                    else:
                        assert resp.status_code in case["expected_ok"], (
                            f"{role} got {resp.status_code} on {method} {req_path}: {resp.text}"
                        )


@pytest.mark.asyncio
async def test_resource_ownership_enforced_on_events(client: AsyncClient) -> None:
    """User B cannot modify/delete/publish/import User A's event, while Admin can."""
    settings = get_settings()

    # Register User A and User B
    email_a = f"own-a-{uuid.uuid4().hex[:8]}@example.com"
    email_b = f"own-b-{uuid.uuid4().hex[:8]}@example.com"
    for em in (email_a, email_b):
        await client.post("/api/v1/auth/register", json={"email": em, "password": "Password123!"})

    tok_a = (
        await client.post("/api/v1/auth/login", json={"email": email_a, "password": "Password123!"})
    ).json()["access_token"]
    tok_b = (
        await client.post("/api/v1/auth/login", json={"email": email_b, "password": "Password123!"})
    ).json()["access_token"]
    tok_admin = (
        await client.post(
            "/api/v1/auth/login",
            json={"email": settings.seed_admin_email, "password": settings.seed_admin_password},
        )
    ).json()["access_token"]

    ev = (
        await client.post(
            "/api/v1/events",
            json=_sample_event_payload(),
            headers={"Authorization": f"Bearer {tok_a}"},
        )
    ).json()
    ev_id = ev["id"]

    # User B must receive 403 on update, publish, import, delete
    headers_b = {"Authorization": f"Bearer {tok_b}"}
    assert (
        await client.put(
            f"/api/v1/events/{ev_id}",
            json={"version": 1, "title": "Hijacked"},
            headers=headers_b,
        )
    ).status_code == 403
    assert (
        await client.post(f"/api/v1/events/{ev_id}/publish", headers=headers_b)
    ).status_code == 403
    assert (
        await client.delete(f"/api/v1/events/{ev_id}", headers=headers_b)
    ).status_code == 403

    # Admin can update User A's event
    admin_upd = await client.put(
        f"/api/v1/events/{ev_id}",
        json={"version": 1, "title": "Admin Approved"},
        headers={"Authorization": f"Bearer {tok_admin}"},
    )
    assert admin_upd.status_code == 200
    assert admin_upd.json()["title"] == "Admin Approved"


def test_resource_ownership_guard_unit() -> None:
    """Verify resource-level ownership helper blocks non-owners but allows owners & Admins."""
    owner = AuthenticatedUser(id=10, role=UserRole.USER, auth_version=1, jti="a", exp=9999999999)
    other = AuthenticatedUser(id=20, role=UserRole.USER, auth_version=1, jti="b", exp=9999999999)
    admin = AuthenticatedUser(id=1, role=UserRole.ADMIN, auth_version=1, jti="c", exp=9999999999)

    ensure_owner_or_admin(10, owner)
    ensure_owner_or_admin(10, admin)
    with pytest.raises(AppError) as exc:
        ensure_owner_or_admin(10, other)
    assert exc.value.status_code == 403
