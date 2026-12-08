"""Requirement-driven tests for Phase 5: Streaming Excel reports, timezone/numeric fidelity, and RBAC."""

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import io
import json
import resource
import uuid

from httpx import AsyncClient
import openpyxl
import pytest

from app.config import get_settings
from app.db import async_session_factory
from app.services.seat_import import process_import_job

pytestmark = pytest.mark.phase5


async def _login(client: AsyncClient, email: str, password: str) -> dict[str, str]:
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _sign_webhook(payload: dict) -> tuple[bytes, str]:
    body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    secret = get_settings().payment_webhook_secret.encode("utf-8")
    sig = hmac.new(secret, body, hashlib.sha256).hexdigest()
    return body, sig


async def _create_published_event(client: AsyncClient, headers: dict[str, str]) -> tuple[int, dict[str, list[int]]]:
    now = datetime.now(timezone.utc)
    ev = (
        await client.post(
            "/api/v1/events",
            json={
                "title": f"ReportShow-{uuid.uuid4().hex[:6]}",
                "description": "Excel report test",
                "category": "concert",
                "venue": "Taipei Arena",
                "sale_start_at": (now - timedelta(hours=1)).isoformat(),
                "sale_end_at": (now + timedelta(hours=24)).isoformat(),
                "zones": [
                    {"code": "VIP", "name": "VIP Zone", "price": 2000},
                    {"code": "A", "name": "Zone A", "price": 1000},
                ],
            },
            headers=headers,
        )
    ).json()
    ev_id = ev["id"]

    csv_data = (
        "zone_code,row_label,seat_number\n"
        "VIP,R1,1\nVIP,R1,2\nA,R1,1\nA,R1,2\n"
    ).encode("utf-8")
    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("rep.csv", csv_data, "text/csv")},
        headers=headers,
    )
    async with async_session_factory() as session:
        await process_import_job(session, imp.json()["id"])

    await client.post(f"/api/v1/events/{ev_id}/publish", headers=headers)
    seats = (await client.get(f"/api/v1/events/{ev_id}/seats", headers=headers)).json()["items"]
    by_zone: dict[str, list[int]] = {"VIP": [], "A": []}
    for s in seats:
        by_zone[s["zone_code"]].append(s["id"])
    return ev_id, by_zone


@pytest.mark.asyncio
async def test_req_6_5_excel_report_sheets_timezone_numeric_cells_and_consistency(
    client: AsyncClient,
) -> None:
    """Workbook has 3 sheets, annotates timezone in headers, and stores all amounts as numbers."""
    settings = get_settings()
    user_headers = await _login(client, settings.seed_user_email, settings.seed_user_password)
    ev_id, seats_by_zone = await _create_published_event(client, user_headers)

    # Order 1: 1 VIP ($2000 + $100 fee = $2100) -> PAID
    o1 = (
        await client.post(
            "/api/v1/orders",
            json={"event_id": ev_id, "seat_ids": [seats_by_zone["VIP"][0]]},
            headers=user_headers,
        )
    ).json()
    wh_body, wh_sig = _sign_webhook(
        {"order_id": o1["id"], "payment_id": "pay_rep1", "status": "success"}
    )
    await client.post(
        "/api/v1/payments/webhook",
        content=wh_body,
        headers={"Content-Type": "application/json", "X-Webhook-Signature": wh_sig},
    )

    # Order 2: 1 Zone A ($1000 + $50 fee = $1050) -> PENDING_PAYMENT
    await client.post(
        "/api/v1/orders",
        json={"event_id": ev_id, "seat_ids": [seats_by_zone["A"][0]]},
        headers=user_headers,
    )

    # Invalid timezone must return 400
    bad_tz = await client.get(
        f"/api/v1/events/{ev_id}/report.xlsx?tz=Mars/Olympus",
        headers=user_headers,
    )
    assert bad_tz.status_code == 400

    # Valid export in Asia/Taipei
    resp = await client.get(
        f"/api/v1/events/{ev_id}/report.xlsx?tz=Asia/Taipei",
        headers=user_headers,
    )
    assert resp.status_code == 200
    assert "spreadsheetml.sheet" in resp.headers["content-type"]

    wb = openpyxl.load_workbook(io.BytesIO(resp.content), data_only=True)
    assert wb.sheetnames == ["Summary", "Zone Summary", "Order Details"]

    # Check Summary timezone header & numeric revenue cells
    ws_sum = wb["Summary"]
    assert "Asia/Taipei" in str(ws_sum["B1"].value)
    sum_map = {ws_sum.cell(r, 1).value: ws_sum.cell(r, 2).value for r in range(2, ws_sum.max_row + 1)}
    assert sum_map["Report Timezone"] == "Asia/Taipei"
    assert isinstance(sum_map["Paid Subtotal"], (int, float)) and sum_map["Paid Subtotal"] == 2000
    assert isinstance(sum_map["Paid Service Fee"], (int, float)) and sum_map["Paid Service Fee"] == 100
    assert isinstance(sum_map["Paid Gross Revenue"], (int, float)) and sum_map["Paid Gross Revenue"] == 2100

    # Check Zone Summary numeric types
    ws_zone = wb["Zone Summary"]
    assert isinstance(ws_zone.cell(2, 3).value, (int, float))  # Unit Price
    assert isinstance(ws_zone.cell(2, 9).value, (int, float)) and ws_zone.cell(2, 9).value == 2000

    # Check Order Details timezone headers & numeric monetary cells
    ws_ord = wb["Order Details"]
    headers_row = [ws_ord.cell(1, c).value for c in range(1, 11)]
    assert "Created At (Asia/Taipei)" in headers_row
    assert "Paid At (Asia/Taipei)" in headers_row
    assert ws_ord.max_row == 3  # header + 2 orders

    for r in (2, 3):
        for col in (6, 7, 8):  # Subtotal, Service Fee, Total Amount
            val = ws_ord.cell(r, col).value
            assert isinstance(val, (int, float)), f"Expected numeric cell at ({r},{col}), got {type(val)}"


@pytest.mark.asyncio
async def test_req_4_report_rbac_viewer_and_admin_all_events_user_only_own_event(
    client: AsyncClient,
) -> None:
    """Viewer and Admin can download any event's report; User is blocked (403) on other users' events."""
    settings = get_settings()
    owner_headers = await _login(client, settings.seed_user_email, settings.seed_user_password)
    viewer_headers = await _login(client, settings.seed_viewer_email, settings.seed_viewer_password)
    admin_headers = await _login(client, settings.seed_admin_email, settings.seed_admin_password)

    ev_id, _ = await _create_published_event(client, owner_headers)

    # Another regular user must get 403
    other_email = f"other-rep-{uuid.uuid4().hex[:6]}@example.com"
    await client.post("/api/v1/auth/register", json={"email": other_email, "password": "Password123!"})
    other_headers = await _login(client, other_email, "Password123!")

    assert (await client.get(f"/api/v1/events/{ev_id}/report.xlsx", headers=other_headers)).status_code == 403
    assert (await client.get(f"/api/v1/events/{ev_id}/report.xlsx", headers=owner_headers)).status_code == 200
    assert (await client.get(f"/api/v1/events/{ev_id}/report.xlsx", headers=viewer_headers)).status_code == 200
    assert (await client.get(f"/api/v1/events/{ev_id}/report.xlsx", headers=admin_headers)).status_code == 200


@pytest.mark.asyncio
async def test_req_6_5_multi_batch_keyset_streaming_constant_memory(
    client: AsyncClient,
) -> None:
    """Streaming 12,000 orders across 3 keyset batches completes with bounded RSS delta."""
    settings = get_settings()
    admin_headers = await _login(client, settings.seed_admin_email, settings.seed_admin_password)
    me = (await client.get("/api/v1/auth/me", headers=admin_headers)).json()
    ev_id, _ = await _create_published_event(client, admin_headers)

    now = datetime.now(timezone.utc)
    records = [
        (
            f"ord_{i:07d}",
            me["id"],
            ev_id,
            1000,
            50,
            1050,
            "PAID",
            now,
            now,
            "pay_bulk",
            now,
            now,
        )
        for i in range(12_000)
    ]
    async with async_session_factory() as session:
        conn = await session.connection()
        raw = (await conn.get_raw_connection()).driver_connection
        await raw.copy_records_to_table(
            "orders",
            records=records,
            columns=[
                "id",
                "user_id",
                "event_id",
                "subtotal",
                "service_fee",
                "total_amount",
                "status",
                "expires_at",
                "paid_at",
                "payment_id",
                "created_at",
                "updated_at",
            ],
        )
        await session.commit()

    rss_before_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    resp = await client.get(f"/api/v1/events/{ev_id}/report.xlsx", headers=admin_headers)
    rss_after_kb = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    assert resp.status_code == 200
    assert len(resp.content) > 50_000
    # On Linux ru_maxrss is in KB; delta should remain well under 100MB
    delta_mb = (rss_after_kb - rss_before_kb) / 1024.0
    assert delta_mb < 100.0
