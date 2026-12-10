"""HTTP middleware for X-Request-Id propagation, unhandled 500 capture, and request timing."""

import logging
import time
import uuid

from fastapi import Request, Response
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware

from app.errors import error_payload
from app.logging_stream import emit_log_event
from app.services.metrics import metrics_collector

logger = logging.getLogger("app.access")


class RequestContextMiddleware(BaseHTTPMiddleware):
    """Attach a unique X-Request-Id to every request/response and record all telemetry (incl. unhandled 500s)."""

    async def dispatch(self, request: Request, call_next) -> Response:
        request_id = request.headers.get("X-Request-Id") or str(uuid.uuid4())
        request.state.request_id = request_id

        start_ns = time.perf_counter_ns()
        try:
            response = await call_next(request)
        except Exception as exc:
            logger.exception(
                "Unhandled exception intercepted by middleware request_id=%s path=%s: %s",
                request_id,
                request.url.path,
                exc,
            )
            response = JSONResponse(
                status_code=500,
                content=error_payload(request, "INTERNAL_ERROR", "Internal server error"),
            )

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
        level = "ERROR" if response.status_code >= 500 else "INFO"
        logger.log(logging.ERROR if response.status_code >= 500 else logging.INFO, msg)
        await emit_log_event(
            request_id=request_id,
            method=request.method,
            path=request.url.path,
            status_code=response.status_code,
            level=level,
            message=msg,
        )
        return response
