"""Per-replica WebSocket fan-out hub with bounded slow-consumer queues and live auth revocation."""

import asyncio
from dataclasses import dataclass, field
import json
import logging

from app.config import get_settings
from app.redis_client import get_redis

logger = logging.getLogger("app.services.realtime")

WS_EVENT_CHANNEL_PREFIX = "ws:event:"
WS_ADMIN_CHANNEL = "ws:admin:monitoring"
WS_AUTH_REVOKE_CHANNEL = "ws:auth:revoke"

CLOSE_SLOW_CONSUMER = 4000
CLOSE_AUTH_REVOKED = 4001


@dataclass(eq=False)
class WSClient:
    """Connected WebSocket subscriber state with a bounded outbound queue."""

    user_id: int
    jti: str
    queue: asyncio.Queue[dict | None]
    event_id: int | None = None
    is_admin: bool = False
    close_code: int | None = None
    close_reason: str = ""
    last_sent_seq: int = 0


class RealtimeHub:
    """In-process fan-out hub fed by Redis Pub/Sub across API replicas."""

    def __init__(self) -> None:
        self._event_clients: dict[int, set[WSClient]] = {}
        self._admin_clients: set[WSClient] = set()
        self._all_clients: set[WSClient] = set()
        self._listener_task: asyncio.Task | None = None

    @property
    def active_connection_count(self) -> int:
        """Return total open WebSocket connections on this replica."""
        return len(self._all_clients)

    def register_event_client(
        self,
        *,
        event_id: int,
        user_id: int,
        jti: str,
        max_queue_size: int | None = None,
    ) -> WSClient:
        """Register a seat-map subscriber with a bounded message queue."""
        qsize = max_queue_size or get_settings().ws_client_queue_size
        client = WSClient(
            user_id=user_id,
            jti=jti,
            event_id=event_id,
            queue=asyncio.Queue(maxsize=qsize),
        )
        self._event_clients.setdefault(event_id, set()).add(client)
        self._all_clients.add(client)
        return client

    def register_admin_client(
        self,
        *,
        user_id: int,
        jti: str,
        max_queue_size: int | None = None,
    ) -> WSClient:
        """Register an Admin monitoring dashboard subscriber."""
        qsize = max_queue_size or get_settings().ws_client_queue_size
        client = WSClient(
            user_id=user_id,
            jti=jti,
            is_admin=True,
            queue=asyncio.Queue(maxsize=qsize),
        )
        self._admin_clients.add(client)
        self._all_clients.add(client)
        return client

    def unregister(self, client: WSClient) -> None:
        """Remove a disconnected subscriber from all local registries."""
        self._all_clients.discard(client)
        if client.is_admin:
            self._admin_clients.discard(client)
        if client.event_id is not None:
            subs = self._event_clients.get(client.event_id)
            if subs is not None:
                subs.discard(client)
                if not subs:
                    self._event_clients.pop(client.event_id, None)

    def _enqueue_or_trip_breaker(self, client: WSClient, payload: dict) -> None:
        """Non-blockingly enqueue payload; trip slow-consumer breaker (4000) if queue is full."""
        if client.close_code is not None:
            return
        try:
            client.queue.put_nowait(payload)
        except asyncio.QueueFull:
            self._force_close(client, CLOSE_SLOW_CONSUMER, "SLOW_CONSUMER_RESYNC_REQUIRED")

    def _force_close(self, client: WSClient, code: int, reason: str) -> None:
        """Mark client for immediate disconnect and wake its writer loop with a None sentinel."""
        if client.close_code is not None:
            return
        client.close_code = code
        client.close_reason = reason
        # Drain one item if full so the None wake sentinel can always be enqueued
        if client.queue.full():
            try:
                client.queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            client.queue.put_nowait(None)
        except asyncio.QueueFull:
            pass

    def dispatch_event_update(self, event_id: int, payload: dict) -> None:
        """Fan out a seat update to all local subscribers watching event_id."""
        for client in list(self._event_clients.get(event_id, ())):
            self._enqueue_or_trip_breaker(client, payload)

    def dispatch_admin_message(self, payload: dict) -> None:
        """Fan out live 1s metrics or alerts to connected Admin dashboards."""
        for client in list(self._admin_clients):
            self._enqueue_or_trip_breaker(client, payload)

    def dispatch_auth_revoke(
        self,
        *,
        user_id: int | None = None,
        jti: str | None = None,
    ) -> None:
        """Immediately disconnect open WebSockets whose user or token was revoked (Q5.1)."""
        for client in list(self._all_clients):
            if (jti and client.jti == jti) or (user_id is not None and not jti and client.user_id == user_id):
                self._force_close(client, CLOSE_AUTH_REVOKED, "AUTH_REVOKED")

    async def _listen_loop(self) -> None:
        """Subscribe to Redis Pub/Sub channels and dispatch messages locally."""
        while True:
            pubsub = None
            try:
                redis = get_redis()
                pubsub = redis.pubsub()
                await pubsub.psubscribe(f"{WS_EVENT_CHANNEL_PREFIX}*")
                await pubsub.subscribe(WS_ADMIN_CHANNEL, WS_AUTH_REVOKE_CHANNEL)

                async for raw_msg in pubsub.listen():
                    msg_type = raw_msg.get("type")
                    if msg_type not in ("message", "pmessage"):
                        continue
                    channel = str(raw_msg.get("channel", ""))
                    data_str = raw_msg.get("data")
                    if not isinstance(data_str, str):
                        continue
                    payload = json.loads(data_str)

                    if channel.startswith(WS_EVENT_CHANNEL_PREFIX):
                        ev_id = int(channel.split(":")[-1])
                        self.dispatch_event_update(ev_id, payload)
                    elif channel == WS_ADMIN_CHANNEL:
                        self.dispatch_admin_message(payload)
                    elif channel == WS_AUTH_REVOKE_CHANNEL:
                        self.dispatch_auth_revoke(
                            user_id=payload.get("user_id"),
                            jti=payload.get("jti"),
                        )
            except asyncio.CancelledError:
                if pubsub is not None:
                    await pubsub.aclose()
                raise
            except Exception as exc:
                logger.warning("Realtime Pub/Sub listener reconnecting after error: %s", exc)
                await asyncio.sleep(0.5)

    def start(self) -> None:
        """Start the background Redis Pub/Sub listener task."""
        if self._listener_task is None or self._listener_task.done():
            self._listener_task = asyncio.create_task(self._listen_loop())

    async def stop(self) -> None:
        """Cancel and await the background Redis Pub/Sub listener task."""
        if self._listener_task is not None:
            self._listener_task.cancel()
            try:
                await self._listener_task
            except asyncio.CancelledError:
                pass
            self._listener_task = None


realtime_hub = RealtimeHub()
