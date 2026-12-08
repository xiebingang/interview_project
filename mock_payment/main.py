"""Mock payment service skeleton for async webhook simulation and request tracing."""

import logging
import os
import uuid

from fastapi import FastAPI, Request, Response

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [mock-payment] %(message)s",
)
logger = logging.getLogger("mock-payment")

app = FastAPI(title="Mock Payment Service", version="0.1.0")


@app.middleware("http")
async def request_id_middleware(request: Request, call_next) -> Response:
    """Propagate or generate X-Request-Id for cross-service log tracing."""
    request_id = request.headers.get("X-Request-Id") or str(uuid.uuid4())
    request.state.request_id = request_id
    logger.info("request_id=%s method=%s path=%s", request_id, request.method, request.url.path)
    response = await call_next(request)
    response.headers["X-Request-Id"] = request_id
    return response


@app.get("/health")
async def health() -> dict[str, str]:
    """Liveness endpoint for Docker healthcheck."""
    return {
        "status": "ok",
        "service": "mock-payment",
        "callback_url": os.getenv("PAYMENT_WEBHOOK_CALLBACK_URL", ""),
    }
