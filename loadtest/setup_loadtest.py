"""Seed a 10,000-seat published event and 3,000 loadtest users, printing k6 config JSON to stdout."""

import asyncio
from datetime import datetime, timedelta, timezone
import json
import uuid

import asyncpg
import redis.asyncio as aioredis

from app.auth.security import create_access_token, hash_password
from app.config import get_settings


async def main() -> None:
    settings = get_settings()
    dsn = settings.database_url.replace("postgresql+asyncpg://", "postgresql://")
    conn = await asyncpg.connect(dsn)
    redis = aioredis.from_url(settings.redis_url, encoding="utf-8", decode_responses=True)

    now = datetime.now(timezone.utc)
    admin_id = await conn.fetchval("SELECT id FROM users WHERE email = $1", settings.seed_admin_email)

    # 1. Create a published 10,000-seat event with 4 zones (2,500 seats each)
    tag = uuid.uuid4().hex[:6]
    event_id = await conn.fetchval(
        """
        INSERT INTO events (
            owner_id, title, description, category, venue,
            sale_start_at, sale_end_at, status, version, seat_event_seq, created_at, updated_at
        )
        VALUES ($1, $2, 'k6 load test event', 'concert', 'Taipei Dome', $3, $4, 'PUBLISHED', 1, 0, $5, $5)
        RETURNING id
        """,
        admin_id,
        f"LoadTest-10k-{tag}",
        now - timedelta(hours=1),
        now + timedelta(hours=24),
        now,
    )

    zones_spec = [("VIP", "VIP Zone", 5800), ("A", "Zone A", 3800), ("B", "Zone B", 2800), ("C", "Zone C", 1800)]
    zone_ids: dict[str, int] = {}
    for code, name, price in zones_spec:
        zid = await conn.fetchval(
            "INSERT INTO event_zones (event_id, code, name, price) VALUES ($1, $2, $3, $4) RETURNING id",
            event_id,
            code,
            name,
            price,
        )
        zone_ids[code] = int(zid)

    seat_records = []
    for code, _, _ in zones_spec:
        zid = zone_ids[code]
        for i in range(2500):
            seat_records.append((event_id, zid, code, f"R{(i // 50) + 1}", str((i % 50) + 1), "AVAILABLE"))

    await conn.copy_records_to_table(
        "seats",
        records=seat_records,
        columns=["event_id", "zone_id", "zone_code", "row_label", "seat_number", "status"],
    )

    hot_seat_ids = [
        int(r["id"])
        for r in await conn.fetch(
            "SELECT id FROM seats WHERE event_id = $1 ORDER BY id ASC LIMIT 200",
            event_id,
        )
    ]

    # 2. Seed 3,000 loadtest users (reusing one precomputed Argon2id hash for fast COPY)
    pw_hash = hash_password("LoadTest123!")
    user_records = [
        (f"lt_{tag}_{i}@example.com", pw_hash, "user", True, 1, now, now)
        for i in range(3000)
    ]
    await conn.copy_records_to_table(
        "users",
        records=user_records,
        columns=["email", "password_hash", "role", "is_active", "auth_version", "created_at", "updated_at"],
    )

    rows = await conn.fetch(
        "SELECT id, role, auth_version FROM users WHERE email LIKE $1 ORDER BY id ASC",
        f"lt_{tag}_%",
    )

    tokens: list[str] = []
    pipe = redis.pipeline()
    for r in rows:
        uid = int(r["id"])
        tok, _, _ = create_access_token(user_id=uid, role=r["role"], auth_version=int(r["auth_version"]))
        tokens.append(tok)
        pipe.set(
            f"auth:user:{uid}",
            json.dumps({"is_active": True, "role": r["role"], "auth_version": int(r["auth_version"])}),
            ex=3600,
        )
    await pipe.execute()

    await redis.aclose()
    await conn.close()

    print(
        json.dumps(
            {
                "event_id": int(event_id),
                "hot_seat_ids": hot_seat_ids,
                "zones": ["VIP", "A", "B", "C"],
                "tokens": tokens,
            }
        )
    )


if __name__ == "__main__":
    asyncio.run(main())
