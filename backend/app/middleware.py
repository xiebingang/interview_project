"""HTTP middleware for X-Request-Id propagation and request timing."""

import logging
import time
import uuid

from fastapi import Request, Response
from starlette.middleware.base import BaseHTTPMiddleware

from app.logging_stream import emit_log_event
from app.services.metrics import metrics_collector

logger = logging.getLogger("app.access")


class RequestContextMiddleware(BaseHTTPMiddleware):
    """Attach a unique X-Request-Id to every request/response and record telemetry."""

    async def dispatch(self, request: Request, call_next) -> Response:
        request_id = request.headers.get("X-Request-Id") or str(uuid.uuid4())
        request.state.request_id = request_id

        start_ns = time.perf_counter_ns()
        response = await call_next(request)
        duration_ms = (time.perf_counter_ns() - start_ns) / 1_000_000

        metrics_collector.record_request(
            duration_ms=duration_ms,
            status_code=response.status_code,
            method=request.method,
            path=request.url.path,
        )

        response.headers["X-Request-Id"] = request_id
        # Log URL path only (never raw query string) to avoid leaking WebSocket/query tokens
        msg = (
            f"request_id={request_id} method={request.method} "
            f"path={request.url.path} status={response.status_code} duration_ms={duration_ms:.2f}"
        )
        logger.info(msg)
        await emit_log_event(
            request_id=request_id,
            method=request.method,
            path=request.url.path,
            status_code=response.status_code,
            message=msg,
        )
        return response
