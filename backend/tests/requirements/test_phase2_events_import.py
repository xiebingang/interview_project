"""Requirement-driven tests for Phase 2: Event CRUD, keyset pagination, optimistic locking, and 100k seat import."""

from datetime import datetime, timedelta, timezone
import io
import json
import time
import uuid

from httpx import AsyncClient
import pytest
from sqlalchemy import func, select, update

from app.config import get_settings
from app.db import async_session_factory
from app.models.import_job import ImportJobStatus
from app.models.seat import Seat, SeatStatus
from app.services.seat_import import process_import_job

pytestmark = pytest.mark.phase2


async def _login(client: AsyncClient, email: str, password: str) -> dict[str, str]:
    resp = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert resp.status_code == 200
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _event_payload(category: str = "concert", title: str | None = None) -> dict:
    now = datetime.now(timezone.utc)
    return {
        "title": title or f"Show-{uuid.uuid4().hex[:6]}",
        "description": "Live show",
        "category": category,
        "venue": "Taipei Dome",
        "sale_start_at": (now + timedelta(hours=1)).isoformat(),
        "sale_end_at": (now + timedelta(days=2)).isoformat(),
        "zones": [
            {"code": "VIP", "name": "VIP", "price": 5800},
            {"code": "A", "name": "Zone A", "price": 3800},
            {"code": "B", "name": "Zone B", "price": 2800},
            {"code": "C", "name": "Zone C", "price": 1800},
        ],
    }


@pytest.mark.asyncio
async def test_req_6_2_keyset_pagination_no_duplicates_or_missing_under_writes(
    client: AsyncClient,
) -> None:
    """Paginating forward with keyset cursor while new events are inserted yields zero duplicates."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)
    cat = f"keyset-{uuid.uuid4().hex[:6]}"

    created_ids: list[int] = []
    for i in range(7):
        r = await client.post(
            "/api/v1/events",
            json=_event_payload(category=cat, title=f"Initial-{i}"),
            headers=headers,
        )
        assert r.status_code == 201
        created_ids.append(r.json()["id"])

    # Fetch page 1 (desc order, limit 3)
    p1 = await client.get(
        f"/api/v1/events?category={cat}&sort_by=created_at&sort_order=desc&limit=3",
        headers=headers,
    )
    assert p1.status_code == 200
    page1_ids = [item["id"] for item in p1.json()["items"]]
    cursor = p1.json()["next_cursor"]
    assert len(page1_ids) == 3
    assert cursor is not None

    # Insert 2 brand new events while user is reading page 1 (OFFSET pagination would duplicate!)
    for j in range(2):
        r = await client.post(
            "/api/v1/events",
            json=_event_payload(category=cat, title=f"MidWrite-{j}"),
            headers=headers,
        )
        assert r.status_code == 201

    # Continue paginating using cursor; must visit remaining 4 original events with 0 duplicates
    seen = list(page1_ids)
    while cursor:
        nxt = await client.get(
            f"/api/v1/events?category={cat}&sort_by=created_at&sort_order=desc&limit=3&cursor={cursor}",
            headers=headers,
        )
        assert nxt.status_code == 200
        seen.extend(item["id"] for item in nxt.json()["items"])
        cursor = nxt.json()["next_cursor"]

    assert len(seen) == len(set(seen)), "Duplicate events returned across pages"
    assert set(seen) == set(created_ids), "Missing events from original snapshot"


@pytest.mark.asyncio
async def test_req_6_2_optimistic_locking_prevents_concurrent_overwrite(
    client: AsyncClient,
) -> None:
    """Second editor submitting stale version receives 409 Conflict instead of overwriting."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)

    ev = (await client.post("/api/v1/events", json=_event_payload(), headers=headers)).json()
    ev_id = ev["id"]
    assert ev["version"] == 1

    # Editor A updates with version=1 -> succeeds, bumps to version=2
    upd_a = await client.put(
        f"/api/v1/events/{ev_id}",
        json={"version": 1, "title": "Editor A Title"},
        headers=headers,
    )
    assert upd_a.status_code == 200
    assert upd_a.json()["version"] == 2

    # Editor B submits stale version=1 -> rejected with 409 Conflict
    upd_b = await client.put(
        f"/api/v1/events/{ev_id}",
        json={"version": 1, "title": "Editor B Overwrite"},
        headers=headers,
    )
    assert upd_b.status_code == 409
    assert upd_b.json()["error"]["code"] == "VERSION_CONFLICT"

    # Verify Editor A's title remained intact
    latest = (await client.get(f"/api/v1/events/{ev_id}", headers=headers)).json()
    assert latest["title"] == "Editor A Title"
    assert latest["version"] == 2


@pytest.mark.asyncio
async def test_req_6_2_delete_blocked_when_seats_locked_or_sold_and_import_blocked_after_publish(
    client: AsyncClient,
) -> None:
    """Events with active seats cannot be deleted, and published events reject seat imports."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)

    ev = (await client.post("/api/v1/events", json=_event_payload(), headers=headers)).json()
    ev_id = ev["id"]

    # Import 2 seats while DRAFT
    csv_data = b"zone_code,row_label,seat_number\nVIP,R1,1\nVIP,R1,2\n"
    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("s.csv", csv_data, "text/csv")},
        headers=headers,
    )
    assert imp.status_code == 202
    async with async_session_factory() as session:
        await process_import_job(session, imp.json()["id"])

    # Publish event
    pub = await client.post(f"/api/v1/events/{ev_id}/publish", headers=headers)
    assert pub.status_code == 200
    assert pub.json()["status"] == "PUBLISHED"

    # Importing after publish must fail with 409
    imp_after = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("s2.csv", b"zone_code,row_label,seat_number\nVIP,R1,3\n", "text/csv")},
        headers=headers,
    )
    assert imp_after.status_code == 409

    # Mark one seat as SOLD -> deleting event must be rejected with 409
    async with async_session_factory() as session:
        await session.execute(
            update(Seat).where(Seat.event_id == ev_id, Seat.seat_number == "1").values(status=SeatStatus.SOLD)
        )
        await session.commit()

    del_resp = await client.delete(f"/api/v1/events/{ev_id}", headers=headers)
    assert del_resp.status_code == 409
    assert del_resp.json()["error"]["code"] == "EVENT_HAS_ORDERS"


@pytest.mark.asyncio
async def test_req_6_2_import_modes_row_numbers_duplicates_and_idempotency(
    client: AsyncClient,
) -> None:
    """Verify CSV & JSON imports, all_or_nothing vs skip_invalid, error row numbers, and SHA-256 idempotency."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)

    ev = (await client.post("/api/v1/events", json=_event_payload(), headers=headers)).json()
    ev_id = ev["id"]

    # 1. File with errors: row 2 unknown zone, row 3 duplicate of row 1
    bad_csv = (
        "zone_code,row_label,seat_number\n"
        "VIP,R1,1\n"
        "NOZONE,R1,2\n"
        "VIP,R1,1\n"
    ).encode("utf-8")

    # all_or_nothing (default): 0 seats inserted, 2 errors with exact row numbers
    r_aon = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("bad.csv", bad_csv, "text/csv")},
        data={"mode": "all_or_nothing"},
        headers=headers,
    )
    assert r_aon.status_code == 202
    job_aon_id = r_aon.json()["id"]

    # Uploading identical content again (even renamed) returns the same job (200 OK)
    r_dup_upload = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("renamed_copy.csv", bad_csv, "text/csv")},
        headers=headers,
    )
    assert r_dup_upload.status_code == 200
    assert r_dup_upload.json()["id"] == job_aon_id

    async with async_session_factory() as session:
        await process_import_job(session, job_aon_id)

    status_aon = (await client.get(f"/api/v1/import-jobs/{job_aon_id}", headers=headers)).json()
    assert status_aon["status"] == ImportJobStatus.FAILED
    assert status_aon["success_count"] == 0
    assert status_aon["error_count"] == 2

    errs = (await client.get(f"/api/v1/import-jobs/{job_aon_id}/errors", headers=headers)).json()
    assert [e["row_number"] for e in errs] == [2, 3]

    # 2. JSON import in skip_invalid mode: valid rows inserted, invalid rows reported
    json_rows = [
        {"zone_code": "VIP", "row_label": "R1", "seat_number": "1"},
        {"zone_code": "VIP", "row_label": "R1", "seat_number": "2"},
        {"zone_code": "INVALID", "row_label": "R1", "seat_number": "3"},
    ]
    r_skip = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("seats.json", json.dumps(json_rows).encode("utf-8"), "application/json")},
        data={"mode": "skip_invalid"},
        headers=headers,
    )
    assert r_skip.status_code == 202
    job_skip_id = r_skip.json()["id"]
    async with async_session_factory() as session:
        await process_import_job(session, job_skip_id)

    status_skip = (await client.get(f"/api/v1/import-jobs/{job_skip_id}", headers=headers)).json()
    assert status_skip["status"] == ImportJobStatus.COMPLETED
    assert status_skip["success_count"] == 2
    assert status_skip["error_count"] == 1

    # 3. Uploading another file colliding with existing DB seat marks row as existing-seat error
    collide_csv = b"zone_code,row_label,seat_number\nVIP,R1,1\nVIP,R1,9\n"
    r_col = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("col.csv", collide_csv, "text/csv")},
        data={"mode": "skip_invalid"},
        headers=headers,
    )
    job_col_id = r_col.json()["id"]
    async with async_session_factory() as session:
        await process_import_job(session, job_col_id)

    col_errs = (await client.get(f"/api/v1/import-jobs/{job_col_id}/errors", headers=headers)).json()
    assert len(col_errs) == 1
    assert col_errs[0]["row_number"] == 1
    assert "already exists" in col_errs[0]["reason"].lower()


@pytest.mark.asyncio
async def test_req_q5_2_deactivated_user_cancels_pending_import_job(
    client: AsyncClient,
) -> None:
    """If the user who submitted an import is deactivated before worker runs, job is CANCELLED."""
    settings = get_settings()
    admin_headers = await _login(client, settings.seed_admin_email, settings.seed_admin_password)

    email = f"deact-{uuid.uuid4().hex[:8]}@example.com"
    reg = await client.post("/api/v1/auth/register", json={"email": email, "password": "Password123!"})
    uid = reg.json()["id"]
    user_headers = await _login(client, email, "Password123!")

    ev = (await client.post("/api/v1/events", json=_event_payload(), headers=user_headers)).json()
    ev_id = ev["id"]

    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("u.csv", b"zone_code,row_label,seat_number\nVIP,R1,1\n", "text/csv")},
        headers=user_headers,
    )
    job_id = imp.json()["id"]

    # Admin deactivates creator before worker processes the job
    patch_resp = await client.patch(
        f"/api/v1/admin/users/{uid}",
        json={"is_active": False},
        headers=admin_headers,
    )
    assert patch_resp.status_code == 200

    async with async_session_factory() as session:
        job = await process_import_job(session, job_id)
        assert job is not None
        assert job.status == ImportJobStatus.CANCELLED
        seat_count = await session.scalar(select(func.count(Seat.id)).where(Seat.event_id == ev_id))
        assert seat_count == 0


@pytest.mark.asyncio
async def test_req_6_2_import_100k_seats_under_60_seconds(client: AsyncClient) -> None:
    """100,000 seats must import cleanly in under 60 seconds."""
    settings = get_settings()
    headers = await _login(client, settings.seed_user_email, settings.seed_user_password)

    ev = (await client.post("/api/v1/events", json=_event_payload(), headers=headers)).json()
    ev_id = ev["id"]

    # Build a 100,000-row CSV in memory
    buf = io.StringIO()
    buf.write("zone_code,row_label,seat_number\n")
    zones = ("VIP", "A", "B", "C")
    for z in zones:
        for i in range(25_000):
            buf.write(f"{z},R{(i // 100) + 1},{(i % 100) + 1}\n")
    csv_bytes = buf.getvalue().encode("utf-8")

    t0 = time.perf_counter()
    imp = await client.post(
        f"/api/v1/events/{ev_id}/seats/import",
        files={"file": ("100k.csv", csv_bytes, "text/csv")},
        headers=headers,
    )
    assert imp.status_code == 202
    job_id = imp.json()["id"]

    async with async_session_factory() as session:
        job = await process_import_job(session, job_id)
    elapsed = time.perf_counter() - t0

    assert job is not None
    assert job.status == ImportJobStatus.COMPLETED
    assert job.success_count == 100_000
    assert job.error_count == 0
    print(f"\n[Benchmark] 100,000-seat CSV import finished in {elapsed:.2f}s (limit: 60s)")
    assert elapsed < 60.0
