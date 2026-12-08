"""Automated verification suite for the FlashTicket frontend UI/UX redesign."""

import json
import os
import re
import unittest
import urllib.error
import urllib.request
from pathlib import Path

FRONTEND_DIR = Path(__file__).resolve().parents[1]
BASE_URL = os.environ.get("FRONTEND_BASE_URL", "http://localhost")

EXPECTED_HTML_FILES = [
    "index.html",
    "event.html",
    "admin.html",
]

EXPECTED_JS_MODULES = [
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


def http_request(path: str, method: str = "GET", token: str | None = None, payload: dict | None = None):
    """Send an HTTP request to the live stack and return (status, headers, body_bytes)."""
    headers = {}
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


class FrontendStaticAndSecurityTests(unittest.TestCase):
    """Verify module structure, import graph integrity, security rules, and proposal coverage."""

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
        """Every page module must import and use escapeHtml."""
        for rel in EXPECTED_JS_MODULES:
            if not rel.startswith("js/pages/"):
                continue
            text = (FRONTEND_DIR / rel).read_text(encoding="utf-8")
            self.assertIn("escapeHtml", text, f"escapeHtml missing in {rel}")

    def test_legacy_redirect_shims(self):
        event_shim = (FRONTEND_DIR / "event.html").read_text(encoding="utf-8")
        admin_shim = (FRONTEND_DIR / "admin.html").read_text(encoding="utf-8")
        self.assertIn("#/events/", event_shim)
        self.assertIn("#/admin/", admin_shim)

    def test_proposal_routes_and_key_features_present(self):
        app_src = (FRONTEND_DIR / "js/app.js").read_text(encoding="utf-8")
        for route_token in [
            "/login",
            "/events",
            "/orders",
            "/manage/events",
            "/manage/events/new",
            "/reports",
            "/admin/monitoring",
            "/admin/alerts",
            "/admin/trace",
            "/admin/users",
            "/access-denied",
        ]:
            self.assertIn(route_token, app_src, f"Route {route_token} missing from app.js")

        api_src = (FRONTEND_DIR / "js/api.js").read_text(encoding="utf-8")
        for err_code in [
            "VERSION_CONFLICT",
            "QUOTA_EXCEEDED",
            "SEAT_UNAVAILABLE",
            "EVENT_HAS_ORDERS",
            "SELF_MODIFICATION_FORBIDDEN",
            "LAST_ADMIN_PROTECTED",
            "PAYMENT_SERVICE_ERROR",
        ]:
            self.assertIn(err_code, api_src, f"Error mapping {err_code} missing from api.js")

        seat_src = (FRONTEND_DIR / "js/pages/seat_map.js").read_text(encoding="utf-8")
        for token in [
            "seat-pattern-locked",
            "seat-pattern-sold",
            "Idempotency-Key",
            "createRafBatcher",
            "Active Seat Hold Found",
            "Test payment options",
        ]:
            self.assertIn(token, seat_src, f"Expected seat map feature '{token}' missing")

        import_src = (FRONTEND_DIR / "js/pages/import_seats.js").read_text(encoding="utf-8")
        for token in ["all_or_nothing", "skip_invalid", "toCsv"]:
            self.assertIn(token, import_src, f"Expected seat import feature '{token}' missing")

        rep_src = (FRONTEND_DIR / "js/pages/reports.js").read_text(encoding="utf-8")
        for token in ["window.XLSX", "50000", "Asia/Taipei", "downloadBlob"]:
            self.assertIn(token, rep_src, f"Expected report feature '{token}' missing")

        admin_src = (FRONTEND_DIR / "js/pages/admin.js").read_text(encoding="utf-8")
        self.assertIn("requireAdmin", admin_src)
        self.assertIn("renderAccessDenied", admin_src)


class FrontendLiveStackIntegrationTests(unittest.TestCase):
    """Smoke tests against the live Nginx + FastAPI stack verifying static serving & role APIs."""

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

    def test_real_auth_and_backend_rbac_enforcement(self):
        admin_tok = self._login("admin@example.com", "Admin1234!")
        user_tok = self._login("user@example.com", "User1234!")
        viewer_tok = self._login("viewer@example.com", "Viewer1234!")

        # Verify /auth/me reflects true backend roles
        for tok, expected_role in [(admin_tok, "admin"), (user_tok, "user"), (viewer_tok, "viewer")]:
            st, _h, body = http_request("/api/v1/auth/me", token=tok)
            self.assertEqual(st, 200)
            self.assertEqual(json.loads(body)["role"], expected_role)

        # Viewer & User cannot access admin endpoints
        for tok in (user_tok, viewer_tok):
            st, _h, _b = http_request("/api/v1/admin/users", token=tok)
            self.assertEqual(st, 403)

        # Admin can access monitoring, alerts, and users
        for path in ("/api/v1/monitoring/metrics?seconds=60", "/api/v1/monitoring/alerts?limit=10", "/api/v1/admin/users"):
            st, _h, _b = http_request(path, token=admin_tok)
            self.assertEqual(st, 200, f"Admin GET {path} failed with {st}")

        # Public/authenticated event seats & Excel report endpoints used by seat_map.js & reports.js
        st_seats, _h, seats_body = http_request("/api/v1/events/1/seats?limit=50", token=user_tok)
        self.assertEqual(st_seats, 200)
        self.assertIn("items", json.loads(seats_body))

        st_rep, rep_headers, rep_body = http_request("/api/v1/events/1/report.xlsx?tz=Asia/Taipei", token=viewer_tok)
        self.assertEqual(st_rep, 200)
        self.assertIn("spreadsheetml", rep_headers.get("Content-Type", ""))
        self.assertTrue(rep_body.startswith(b"PK"), "Excel report must be a valid .xlsx ZIP archive")


if __name__ == "__main__":
    unittest.main(verbosity=2)
