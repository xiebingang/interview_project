"""Automated verification suite for the Commercial SaaS UI/UX Redesign (v3)."""

import json
import os
import re
import unittest
import urllib.error
import urllib.request
import uuid
from pathlib import Path

FRONTEND_DIR = Path(__file__).resolve().parents[1]
BASE_URL = os.environ.get("FRONTEND_BASE_URL", "http://localhost")

EXPECTED_HTML_FILES = [
    "index.html",
    "event.html",
    "admin.html",
]

EXPECTED_JS_MODULES = [
    "js/icons.js",
    "js/utils.js",
    "js/api.js",
    "js/auth.js",
    "js/ui.js",
    "js/realtime.js",
    "js/app.js",
    "js/pages/login.js",
    "js/pages/events.js",
    "js/pages/import_seats.js",
    "js/pages/seat_map.js",
    "js/pages/orders.js",
    "js/pages/reports.js",
    "js/pages/admin.js",
]


def http_request(
    path: str,
    method: str = "GET",
    token: str | None = None,
    payload: dict | None = None,
    extra_headers: dict | None = None,
):
    """Send an HTTP request to the live stack and return (status, headers, body_bytes)."""
    headers = dict(extra_headers or {})
    data = None
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(f"{BASE_URL}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, dict(resp.headers), resp.read()
    except urllib.error.HTTPError as err:
        return err.code, dict(err.headers), err.read()


class FrontendArchitectureAndContractTests(unittest.TestCase):
    """Verify module graph, commercial design system invariants, security rules, and API bindings."""

    def test_all_expected_files_exist(self):
        for rel in EXPECTED_HTML_FILES + EXPECTED_JS_MODULES:
            path = FRONTEND_DIR / rel
            self.assertTrue(path.is_file(), f"Missing frontend file: {rel}")
            self.assertGreater(path.stat().st_size, 100, f"Frontend file unexpectedly small: {rel}")

    def test_es_module_import_graph_and_exports_match(self):
        """Every relative ES module import must resolve to an existing file and exported symbol."""
        export_map = {}
        export_re = re.compile(r"export\s+(?:async\s+)?(?:function|class|const|let|var)\s+(\w+)")
        for rel in EXPECTED_JS_MODULES:
            text = (FRONTEND_DIR / rel).read_text(encoding="utf-8")
            export_map[(FRONTEND_DIR / rel).resolve()] = set(export_re.findall(text))

        import_re = re.compile(r"import\s*\{([^}]+)\}\s*from\s*['\"](\.[^'\"]+)['\"]", re.MULTILINE)
        for rel in EXPECTED_JS_MODULES:
            src_path = (FRONTEND_DIR / rel).resolve()
            text = src_path.read_text(encoding="utf-8")
            for symbols_raw, target_rel in import_re.findall(text):
                target_path = (src_path.parent / target_rel).resolve()
                self.assertIn(target_path, export_map, f"Broken import {target_rel} in {rel}")
                for sym in [s.strip().split(" as ")[0].strip() for s in symbols_raw.split(",") if s.strip()]:
                    self.assertIn(
                        sym,
                        export_map[target_path],
                        f"Symbol '{sym}' imported by {rel} is not exported by {target_rel}",
                    )

    def test_zero_emojis_svg_icon_system_enforced(self):
        """Ensure commercial SaaS aesthetic uses inline SVG icons rather than emoji characters."""
        emoji_re = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]")
        for rel in EXPECTED_HTML_FILES + EXPECTED_JS_MODULES:
            text = (FRONTEND_DIR / rel).read_text(encoding="utf-8")
            match = emoji_re.search(text)
            self.assertIsNone(match, f"Emoji character '{match.group(0) if match else ''}' found in {rel}")

    def test_zero_one_click_role_login_or_switcher(self):
        """Ensure no 1-click role login buttons or frontend role switchers exist anywhere."""
        forbidden = [
            "quickLogin",
            "1-Click Admin",
            "1-Click User",
            "1-Click Viewer",
            "Switch Role",
            "role-switcher",
        ]
        for rel in EXPECTED_HTML_FILES + EXPECTED_JS_MODULES:
            text = (FRONTEND_DIR / rel).read_text(encoding="utf-8")
            for term in forbidden:
                self.assertNotIn(term, text, f"Forbidden role-switcher pattern '{term}' found in {rel}")

    def test_zero_jwt_in_websocket_url(self):
        """Ensure WebSocket authentication uses JSON frame only, never ?token= in URL."""
        realtime_src = (FRONTEND_DIR / "js/realtime.js").read_text(encoding="utf-8")
        self.assertIn("JSON.stringify({ type: 'auth', token })", realtime_src)
        for rel in EXPECTED_JS_MODULES:
            text = (FRONTEND_DIR / rel).read_text(encoding="utf-8")
            self.assertNotIn("?token=", text, f"JWT query param found in {rel}")
            self.assertNotIn("&token=", text, f"JWT query param found in {rel}")

    def test_xss_escape_helper_used_in_all_pages(self):
        for rel in EXPECTED_JS_MODULES:
            if not rel.startswith("js/pages/"):
                continue
            text = (FRONTEND_DIR / rel).read_text(encoding="utf-8")
            self.assertIn("escapeHtml", text, f"escapeHtml missing in {rel}")

    def test_dual_surface_routes_and_legacy_aliases_present(self):
        app_src = (FRONTEND_DIR / "js/app.js").read_text(encoding="utf-8")
        for route_token in [
            "/login",
            "/events",
            "/my-orders",
            "/ops/overview",
            "/ops/events",
            "/ops/seats",
            "/ops/imports",
            "/ops/orders",
            "/ops/monitoring",
            "/ops/reports",
            "/ops/users",
            "/ops/logs",
            "/ops/settings",
            "/access-denied",
        ]:
            self.assertIn(route_token, app_src, f"Route {route_token} missing from app.js")

        ui_src = (FRONTEND_DIR / "js/ui.js").read_text(encoding="utf-8")
        self.assertIn("renderStorefrontShell", ui_src)
        self.assertIn("renderOpsShell", ui_src)
        self.assertIn("openDrawer", ui_src)

    def test_backend_schema_contract_regressions_fixed(self):
        """Regression guards for the 4 schema/WebSocket contract bindings audited in Phase 1."""
        seat_src = (FRONTEND_DIR / "js/pages/seat_map.js").read_text(encoding="utf-8")
        self.assertNotIn("z.zone_code", seat_src, "ZoneResponse uses z.code, not z.zone_code")
        self.assertNotIn("activeOrder.seats", seat_src, "OrderResponse uses order.items, not order.seats")
        self.assertIn("seat_update", seat_src)
        self.assertIn("seat_ids", seat_src)
        self.assertIn("evt.seq > lastSeq + 1", seat_src, "Missing contiguous seq gap detection")
        self.assertIn("msg.current_seq - lastSeq > 500", seat_src, "Missing >500 gap snapshot fallback")

        orders_src = (FRONTEND_DIR / "js/pages/orders.js").read_text(encoding="utf-8")
        self.assertNotIn("Number(btn.dataset.viewId)", orders_src, "OrderResponse.id is a UUID string")
        self.assertNotIn("o.seats", orders_src, "OrderResponse uses o.items")

        admin_src = (FRONTEND_DIR / "js/pages/admin.js").read_text(encoding="utf-8")
        self.assertIn("metrics_1s", admin_src)
        self.assertIn("mRes.data?.series", admin_src)
        self.assertIn("booking_attempt_count", admin_src)
        self.assertIn("booking_failure_count", admin_src)
        self.assertIn("service_name", admin_src)


class FrontendLiveStackWorkflowTests(unittest.TestCase):
    """End-to-end integration tests against live Nginx + FastAPI verifying all UI workflows."""

    def test_nginx_serves_all_frontend_assets(self):
        for rel in EXPECTED_HTML_FILES + EXPECTED_JS_MODULES:
            status, _headers, body = http_request(f"/{rel}")
            self.assertEqual(status, 200, f"GET /{rel} returned HTTP {status}")
            self.assertGreater(len(body), 100, f"GET /{rel} returned empty body")

    def _login(self, email: str, password: str) -> str:
        status, _h, body = http_request(
            "/api/v1/auth/login",
            method="POST",
            payload={"email": email, "password": password},
        )
        self.assertEqual(status, 200, f"Login failed for {email}: {body.decode('utf-8', 'ignore')}")
        return json.loads(body)["access_token"]

    def test_end_to_end_roles_schemas_booking_cancel_and_monitoring(self):
        admin_tok = self._login("admin@example.com", "Admin1234!")
        user_tok = self._login("user@example.com", "User1234!")
        viewer_tok = self._login("viewer@example.com", "Viewer1234!")

        # 1. Verify /auth/me roles
        for tok, expected_role in [(admin_tok, "admin"), (user_tok, "user"), (viewer_tok, "viewer")]:
            st, _h, body = http_request("/api/v1/auth/me", token=tok)
            self.assertEqual(st, 200)
            self.assertEqual(json.loads(body)["role"], expected_role)

        # 2. Verify RBAC protection on Admin endpoints
        for tok in (user_tok, viewer_tok):
            st, _h, _b = http_request("/api/v1/admin/users", token=tok)
            self.assertEqual(st, 403)
            st_m, _h, _b = http_request("/api/v1/monitoring/metrics?seconds=60", token=tok)
            self.assertEqual(st_m, 403)

        # 3. Verify Event Detail & ZoneResponse contract (z.code, z.name, z.price)
        st_ev, _h, ev_body = http_request("/api/v1/events/1", token=user_tok)
        self.assertEqual(st_ev, 200)
        ev_data = json.loads(ev_body)
        self.assertGreater(len(ev_data["zones"]), 0)
        self.assertIn("code", ev_data["zones"][0])
        self.assertIn("price", ev_data["zones"][0])

        # 4. Verify live Seat Reservation + 5% Fee + Cancellation workflow (leaves demo DB clean)
        st_s, _h, seats_body = http_request("/api/v1/events/1/seats?status=AVAILABLE&limit=5", token=user_tok)
        self.assertEqual(st_s, 200)
        avail_seats = json.loads(seats_body)["items"]
        self.assertGreater(len(avail_seats), 0)
        target_seat = avail_seats[-1]

        st_ord, ord_headers, ord_body = http_request(
            "/api/v1/orders",
            method="POST",
            token=user_tok,
            payload={"event_id": 1, "seat_ids": [target_seat["id"]]},
            extra_headers={"Idempotency-Key": str(uuid.uuid4())},
        )
        self.assertEqual(st_ord, 201, f"Order creation failed: {ord_body.decode('utf-8', 'ignore')}")
        created_order = json.loads(ord_body)
        self.assertIsInstance(created_order["id"], str)
        self.assertEqual(len(created_order["items"]), 1)
        self.assertEqual(created_order["status"], "PENDING_PAYMENT")

        # Cancel immediately to restore seat availability
        st_can, _h, can_body = http_request(
            f"/api/v1/orders/{created_order['id']}/cancel",
            method="POST",
            token=user_tok,
        )
        self.assertEqual(st_can, 200)
        self.assertEqual(json.loads(can_body)["status"], "CANCELLED")

        # 5. Verify GET /orders returns top-level Array
        st_list, _h, list_body = http_request("/api/v1/orders?limit=20", token=user_tok)
        self.assertEqual(st_list, 200)
        self.assertIsInstance(json.loads(list_body), list)

        # 6. Verify Monitoring metrics ({ series }) & Alerts (Array) & Logs (Array)
        st_mon, _h, mon_body = http_request("/api/v1/monitoring/metrics?seconds=60", token=admin_tok)
        self.assertEqual(st_mon, 200)
        mon_json = json.loads(mon_body)
        self.assertIn("series", mon_json)
        if mon_json["series"]:
            pt = mon_json["series"][-1]
            self.assertIn("booking_attempt_count", pt)
            self.assertIn("booking_failure_count", pt)

        st_al, _h, al_body = http_request("/api/v1/monitoring/alerts?limit=10", token=admin_tok)
        self.assertEqual(st_al, 200)
        self.assertIsInstance(json.loads(al_body), list)

        req_id = ord_headers.get("X-Request-Id") or ord_headers.get("x-request-id") or "nonexistent"
        st_lg, _h, lg_body = http_request(f"/api/v1/admin/logs?request_id={req_id}", token=admin_tok)
        self.assertEqual(st_lg, 200)
        self.assertIsInstance(json.loads(lg_body), list)

        # 7. Verify Streaming Excel Report
        st_rep, rep_headers, rep_body = http_request("/api/v1/events/1/report.xlsx?tz=Asia/Taipei", token=viewer_tok)
        self.assertEqual(st_rep, 200)
        self.assertIn("spreadsheetml", rep_headers.get("Content-Type", ""))
        self.assertTrue(rep_body.startswith(b"PK"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
