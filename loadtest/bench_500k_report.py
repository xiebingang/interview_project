"""Reproducible 500,000-order Excel export benchmark inside the 512 MiB API container.

Usage (with Docker Compose stack running):
    docker compose exec -T api-1 python - < loadtest/bench_500k_report.py
"""

import asyncio
from datetime import datetime, timedelta, timezone
import os
import resource
import time
import uuid

from sqlalchemy import delete, select, text

from app.db import async_session_factory
from app.models.event import Event, EventStatus, EventZone
from app.models.user import User
from app.services.report import generate_event_report_xlsx

TOTAL_ORDERS = 500_000
CHUNK_SIZE = 50_000


def _rss_mib() -> float:
    """Return peak process RSS in MiB (Linux ru_maxrss is in KiB)."""
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # macOS reports bytes; Linux inside Docker reports KiB
    if rss > 10 * 1024 * 1024:
        return rss / (1024 * 1024)
    return rss / 1024.0


async def main() -> None:
    now = datetime.now(timezone.utc)
    async with async_session_factory() as session:
        admin = await session.scalar(select(User).order_by(User.id.asc()).limit(1))
        assert admin is not None, "Seed user missing"

        ev = Event(
            owner_id=admin.id,
            title=f"500k-Bench-{uuid.uuid4().hex[:6]}",
            description="500,000-order constant-memory report benchmark",
            category="benchmark",
            venue="Taipei Dome",
            sale_start_at=now - timedelta(hours=1),
            sale_end_at=now + timedelta(hours=24),
            status=EventStatus.PUBLISHED,
            version=1,
        )
        ev.zones.append(EventZone(code="A", name="Zone A", price=1000))
        session.add(ev)
        await session.commit()
        await session.refresh(ev)
        event_id = ev.id

        # Bulk-seed 500,000 synthetic orders in 50k chunks inside PostgreSQL using generate_series
        print(f"Seeding {TOTAL_ORDERS:,} orders for Event #{event_id}...")
        t_seed = time.perf_counter()
        for start in range(1, TOTAL_ORDERS + 1, CHUNK_SIZE):
            end = min(TOTAL_ORDERS, start + CHUNK_SIZE - 1)
            await session.execute(
                text(
                    """
                    INSERT INTO orders (
                        id, user_id, event_id, subtotal, service_fee, total_amount,
                        status, expires_at, paid_at, created_at, updated_at
                    )
                    SELECT
                        'b500k-' || LPAD(gs::text, 9, '0'),
                        :uid,
                        :eid,
                        1000,
                        50,
                        1050,
                        'PAID',
                        NOW() + INTERVAL '10 minutes',
                        NOW(),
                        NOW(),
                        NOW()
                    FROM generate_series(:s, :e) AS gs
                    """
                ),
                {"uid": admin.id, "eid": event_id, "s": start, "e": end},
            )
            await session.commit()
        print(f"Seeded {TOTAL_ORDERS:,} orders in {time.perf_counter() - t_seed:.2f}s")

    # Measure constant-memory Excel export
    rss_before = _rss_mib()
    t0 = time.perf_counter()
    async with async_session_factory() as report_session:
        xlsx_path = await generate_event_report_xlsx(
            report_session,
            event_id=event_id,
            tz_name="Asia/Taipei",
        )
    elapsed = time.perf_counter() - t0
    file_mib = os.path.getsize(xlsx_path) / (1024 * 1024)
    rss_peak = _rss_mib()

    print(
        f"[500k Benchmark] Completed in {elapsed:.2f}s | "
        f"File: {file_mib:.2f} MiB | Peak RSS: {rss_peak:.2f} MiB (before: {rss_before:.2f} MiB)"
    )

    if os.path.exists(xlsx_path):
        os.remove(xlsx_path)

    # Clean up benchmark orders & event so dev database stays clean
    async with async_session_factory() as cleanup_session:
        await cleanup_session.execute(text("DELETE FROM orders WHERE event_id = :eid"), {"eid": event_id})
        await cleanup_session.execute(delete(Event).where(Event.id == event_id))
        await cleanup_session.commit()


if __name__ == "__main__":
    asyncio.run(main())
