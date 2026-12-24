"""Real Postgres + PostgREST integration proof for BIM-303 rules import.

Runs ONLY when ``RULES_DB_INTEGRATION_ENABLED=1`` (skipped in normal unit test
runs so ``CI / API Quality`` stays unaffected).

Architecture (zero FakeTable, zero mocked DB rows, zero dependency_overrides):
  - FastAPI ``TestClient(app)`` calls ``SUPABASE_URL=http://127.0.0.1:<port>``.
  - A minimal in-process HTTP gateway shim on ``127.0.0.1:<port>``:
      * handles ONLY ``/auth/v1/user`` for two ephemeral test Bearer tokens
        (returning ``auth.users.id`` + email — NO role field), while
        ``get_current_user`` still queries ``public.profiles`` (``role``,
        ``is_active``) from the real Postgres database via PostgREST;
      * transparently proxies all ``/rest/v1/*`` requests to the real
        ``postgrest/postgrest`` instance backed by real PostgreSQL 16 with
        ``supabase/migrations/`` applied.
  - Direct SQL before/after snapshots are read via ``psql`` against the real
    isolated PostgreSQL database.
"""

from __future__ import annotations

import http.client
import json
import os
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

ENABLED = os.environ.get("RULES_DB_INTEGRATION_ENABLED") == "1"

ADMIN_USER_ID = "11111111-1111-4111-8111-111111111111"
ENGINEER_USER_ID = "22222222-2222-4222-8222-222222222222"
TARGET_RULE_UUID = "33333333-3333-4333-8333-333333333333"
TARGET_RULE_ID = "BIM303_TARGET"

CSV_HEADER = (
    "rule_id,name,device_type,document,clause,conditions,value,value_kind,"
    "room_types,min_height_m,max_height_m,source_url,status,verification_status"
)

HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length",
}


def _psql(sql: str, *, json_output: bool = False) -> str:
    cmd = ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-At", "-c", sql]
    res = subprocess.run(cmd, check=True, capture_output=True, text=True)
    out = res.stdout.strip()
    if json_output and not out:
        return "[]"
    return out


def _snapshot_rule(rule_id: str = TARGET_RULE_ID) -> dict[str, Any]:
    sql = (
        "select row_to_json(t) from ("
        "select id::text, rule_id, name, value::text, threshold::text, "
        "document, clause, source_url, status, verification_status "
        f"from public.rules where rule_id = '{rule_id}'"
        ") t"
    )
    raw = _psql(sql)
    if not raw:
        raise AssertionError(f"Expected rule {rule_id!r} to exist in public.rules")
    return dict(json.loads(raw))


def _rules_count() -> int:
    return int(_psql("select count(*) from public.rules"))


def _make_gateway_server(
    postgrest_url: str,
    tokens: dict[str, dict[str, str]],
) -> ThreadingHTTPServer:
    parsed = urlsplit(postgrest_url)
    pg_host = parsed.hostname or "127.0.0.1"
    pg_port = parsed.port or 3000

    class GatewayHandler(BaseHTTPRequestHandler):
        def log_message(self, _format: str, *_args: Any) -> None:
            return

        def _respond_json(self, code: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _handle_auth_user(self) -> None:
            auth = self.headers.get("Authorization", "")
            if not auth.startswith("Bearer "):
                self._respond_json(401, {"msg": "Missing bearer token"})
                return
            token = auth.split(" ", 1)[1].strip()
            user = tokens.get(token)
            if user is None:
                self._respond_json(401, {"msg": "Invalid test token"})
                return
            self._respond_json(
                200,
                {
                    "id": user["id"],
                    "email": user["email"],
                    "aud": "authenticated",
                    "role": "authenticated",
                    "app_metadata": {},
                    "user_metadata": {},
                    "created_at": "2026-01-01T00:00:00Z",
                },
            )

        def _proxy_postgrest(self) -> None:
            rest_path = self.path
            if rest_path.startswith("/rest/v1"):
                rest_path = rest_path[len("/rest/v1") :] or "/"

            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length) if length > 0 else None

            forward_headers = {
                k: v
                for k, v in self.headers.items()
                if k.lower() not in HOP_BY_HOP_HEADERS
            }
            conn = http.client.HTTPConnection(pg_host, pg_port, timeout=15)
            try:
                conn.request(
                    self.command, rest_path, body=body, headers=forward_headers
                )
                resp = conn.getresponse()
                resp_body = resp.read()
                self.send_response(resp.status)
                for hk, hv in resp.getheaders():
                    if hk.lower() not in HOP_BY_HOP_HEADERS:
                        self.send_header(hk, hv)
                self.send_header("Content-Length", str(len(resp_body)))
                self.end_headers()
                self.wfile.write(resp_body)
            finally:
                conn.close()

        def _dispatch(self) -> None:
            path_only = urlsplit(self.path).path
            if path_only == "/auth/v1/user" and self.command == "GET":
                self._handle_auth_user()
                return
            if path_only.startswith("/rest/v1"):
                self._proxy_postgrest()
                return
            self._respond_json(404, {"msg": f"Unsupported shim route: {path_only}"})

        def do_GET(self) -> None:  # noqa: N802
            self._dispatch()

        def do_POST(self) -> None:  # noqa: N802
            self._dispatch()

        def do_PATCH(self) -> None:  # noqa: N802
            self._dispatch()

        def do_PUT(self) -> None:  # noqa: N802
            self._dispatch()

        def do_DELETE(self) -> None:  # noqa: N802
            self._dispatch()

    return ThreadingHTTPServer(("127.0.0.1", 0), GatewayHandler)


@unittest.skipUnless(
    ENABLED, "Set RULES_DB_INTEGRATION_ENABLED=1 to run DB integration"
)
class TestRulesImportRealPostgres(unittest.TestCase):
    """End-to-end proof against real Postgres + PostgREST + real RBAC."""

    gateway: ThreadingHTTPServer
    gateway_thread: threading.Thread
    admin_token: str
    engineer_token: str
    client: Any

    @classmethod
    def setUpClass(cls) -> None:
        pg_host = os.environ.get("PGHOST", "")
        if pg_host not in {"127.0.0.1", "localhost"}:
            raise RuntimeError(
                f"Refusing to run integration test against non-local PGHOST={pg_host!r}"
            )

        postgrest_url = os.environ["POSTGREST_URL"]
        cls.admin_token = os.environ["TEST_ADMIN_AUTH_TOKEN"]
        cls.engineer_token = os.environ["TEST_ENGINEER_AUTH_TOKEN"]

        cls.gateway = _make_gateway_server(
            postgrest_url,
            {
                cls.admin_token: {
                    "id": ADMIN_USER_ID,
                    "email": "admin-ci@test.local",
                },
                cls.engineer_token: {
                    "id": ENGINEER_USER_ID,
                    "email": "engineer-ci@test.local",
                },
            },
        )
        port = cls.gateway.server_address[1]
        cls.gateway_thread = threading.Thread(
            target=cls.gateway.serve_forever, daemon=True
        )
        cls.gateway_thread.start()

        os.environ["SUPABASE_URL"] = f"http://127.0.0.1:{port}"
        os.environ["SUPABASE_ANON_KEY"] = os.environ["TEST_ANON_JWT"]
        os.environ["SUPABASE_SERVICE_ROLE_KEY"] = os.environ["TEST_SERVICE_ROLE_JWT"]

        from fastapi.testclient import TestClient

        from src.core.config import get_settings
        from src.infrastructure.supabase import _get_cached_client
        from src.main import app

        get_settings.cache_clear()
        _get_cached_client.cache_clear()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.gateway.shutdown()
        cls.gateway.server_close()

    def setUp(self) -> None:
        _psql(
            f"""
            insert into auth.users (id, email) values
              ('{ADMIN_USER_ID}', 'admin-ci@test.local'),
              ('{ENGINEER_USER_ID}', 'engineer-ci@test.local')
            on conflict (id) do nothing;

            insert into public.profiles (id, email, role, is_active) values
              ('{ADMIN_USER_ID}', 'admin-ci@test.local', 'admin', true),
              ('{ENGINEER_USER_ID}', 'engineer-ci@test.local', 'engineer', true)
            on conflict (id) do update
              set role = excluded.role, is_active = excluded.is_active;

            delete from public.rules;
            insert into public.rules (
              id, rule_id, name, device_type, document, clause, conditions,
              value, threshold, value_kind, room_types, min_height_m, max_height_m,
              source_url, status, verification_status
            ) values (
              '{TARGET_RULE_UUID}',
              '{TARGET_RULE_ID}',
              'Початкове правило',
              'smoke_detector',
              'ДБН В.2.5-56:2014',
              null,
              '{{}}'::jsonb,
              9,
              9,
              'max_grid_spacing_m',
              '{{}}'::text[],
              null,
              3.5,
              null,
              'needs_review',
              'needs_review'
            );
            """
        )

    def _auth(self, token: str) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {token}",
            "Content-Type": "text/csv; charset=utf-8",
        }

    def test_full_real_postgres_postgrest_scenarios(self) -> None:
        from src.modules.placement.service import select_rule_for_room

        initial = _snapshot_rule()
        print("\n[SEED] SQL snapshot:", json.dumps(initial, ensure_ascii=False))
        self.assertEqual(initial["id"], TARGET_RULE_UUID)
        self.assertEqual(initial["verification_status"], "needs_review")

        # ── Scenario 1: Conflict import (both directions) as admin ────────────
        conflict_csv = (
            "\n".join(
                [
                    CSV_HEADER,
                    f"{TARGET_RULE_ID},Конфлікт1,smoke_detector,ДБН,,{{}},5,"
                    "max_grid_spacing_m,,,3.5,,verified,needs_review",
                    "CONFLICT_REVERSE,Конфлікт2,smoke_detector,ДБН,6.5,{},5,"
                    "max_grid_spacing_m,,,3.5,https://uas.gov.ua/,needs_review,verified",
                ]
            )
            + "\n"
        )
        r_conflict = self.client.post(
            "/api/v1/rules/import",
            content=conflict_csv.encode("utf-8"),
            headers=self._auth(self.admin_token),
        )
        after_conflict = _snapshot_rule()
        print(
            f"[SCENARIO 1 - CONFLICT] HTTP {r_conflict.status_code}:",
            json.dumps(r_conflict.json(), ensure_ascii=False),
        )
        print(
            "[SCENARIO 1 - SQL AFTER]:",
            json.dumps(after_conflict, ensure_ascii=False),
        )
        self.assertEqual(r_conflict.status_code, 200)
        self.assertEqual(r_conflict.json()["imported"], 0)
        self.assertEqual(r_conflict.json()["failed"], 2)
        self.assertEqual(after_conflict, initial)
        self.assertEqual(_rules_count(), 1)

        # ── Scenario 2: Invalid UTF-8 bytes (0xFF in name and rule_id) ────────
        bad_name = (
            CSV_HEADER
            + f"\n{TARGET_RULE_ID},__B__,smoke_detector,ДБН,6.5,{{}},5,"
            "max_grid_spacing_m,,,3.5,https://uas.gov.ua/,verified,verified\n"
        ).encode("utf-8").replace(b"__B__", b"bad\xffname")
        bad_id = (
            CSV_HEADER
            + "\n__ID__,Назва,smoke_detector,ДБН,6.5,{},5,"
            "max_grid_spacing_m,,,3.5,https://uas.gov.ua/,verified,verified\n"
        ).encode("utf-8").replace(b"__ID__", b"BIM303_\xff")

        r_utf8_name = self.client.post(
            "/api/v1/rules/import",
            content=bad_name,
            headers=self._auth(self.admin_token),
        )
        r_utf8_id = self.client.post(
            "/api/v1/rules/import",
            content=bad_id,
            headers=self._auth(self.admin_token),
        )
        after_utf8 = _snapshot_rule()
        print(
            f"[SCENARIO 2a - UTF8 NAME] HTTP {r_utf8_name.status_code}:",
            json.dumps(r_utf8_name.json(), ensure_ascii=False),
        )
        print(
            f"[SCENARIO 2b - UTF8 RULE_ID] HTTP {r_utf8_id.status_code}:",
            json.dumps(r_utf8_id.json(), ensure_ascii=False),
        )
        print("[SCENARIO 2 - SQL AFTER]:", json.dumps(after_utf8, ensure_ascii=False))
        self.assertEqual(r_utf8_name.status_code, 400)
        self.assertEqual(r_utf8_id.status_code, 400)
        self.assertEqual(after_utf8, initial)
        self.assertEqual(_rules_count(), 1)

        # ── Scenario 3: Valid update with UTF-8 BOM + Cyrillic preserves UUID ─
        valid_csv = (
            "\n".join(
                [
                    CSV_HEADER,
                    f"{TARGET_RULE_ID},Оновлене кириличне правило,smoke_detector,"
                    "ДСТУ EN 54-14:2021,6.5.2,{},8.5,max_grid_spacing_m,,,3.5,"
                    "https://uas.gov.ua/,verified,verified",
                ]
            )
            + "\n"
        )
        r_valid = self.client.post(
            "/api/v1/rules/import",
            content=b"\xef\xbb\xbf" + valid_csv.encode("utf-8"),
            headers=self._auth(self.admin_token),
        )
        after_valid = _snapshot_rule()
        print(
            f"[SCENARIO 3 - VALID UPDATE + BOM] HTTP {r_valid.status_code}:",
            json.dumps(r_valid.json(), ensure_ascii=False),
        )
        print("[SCENARIO 3 - SQL AFTER]:", json.dumps(after_valid, ensure_ascii=False))
        self.assertEqual(r_valid.status_code, 200)
        self.assertEqual(r_valid.json()["imported"], 1)
        self.assertEqual(r_valid.json()["failed"], 0)
        self.assertEqual(after_valid["id"], TARGET_RULE_UUID)
        self.assertEqual(after_valid["name"], "Оновлене кириличне правило")
        self.assertEqual(float(after_valid["value"]), 8.5)
        self.assertEqual(after_valid["status"], "verified")
        self.assertEqual(after_valid["verification_status"], "verified")

        # ── Scenario 4: GET /api/v1/rules vs placement/service.py on same DB ──
        r_get = self.client.get(
            "/api/v1/rules",
            headers={"Authorization": f"Bearer {self.admin_token}"},
        )
        self.assertEqual(r_get.status_code, 200)
        get_item = next(
            i for i in r_get.json()["items"] if i["id"] == TARGET_RULE_UUID
        )
        db_rows = json.loads(
            _psql(
                "select coalesce(json_agg(r), '[]') from public.rules r",
                json_output=True,
            )
        )
        resolved = select_rule_for_room(
            db_rows,
            device_type="smoke_detector",
            room_type="office",
            room_height_m=3.0,
            value_kind="max_grid_spacing_m",
        )
        print(
            "[SCENARIO 4 - GET vs RESOLVER]:",
            json.dumps(
                {
                    "get_http_status": r_get.status_code,
                    "get_id": get_item["id"],
                    "get_status": get_item["status"],
                    "get_value": get_item["value"],
                    "resolver_id": resolved.id if resolved else None,
                    "resolver_status": resolved.status if resolved else None,
                    "resolver_threshold": resolved.threshold if resolved else None,
                },
                ensure_ascii=False,
            ),
        )
        self.assertIsNotNone(resolved)
        assert resolved is not None
        self.assertEqual(get_item["id"], TARGET_RULE_UUID)
        self.assertEqual(resolved.id, TARGET_RULE_UUID)
        self.assertEqual(get_item["status"], "verified")
        self.assertEqual(resolved.status, "verified")
        self.assertEqual(float(get_item["value"]), 8.5)
        self.assertEqual(resolved.threshold, 8.5)

        # ── Scenario 5: Real RBAC POST 403 as engineer ────────────────────────
        engineer_csv = (
            "\n".join(
                [
                    CSV_HEADER,
                    f"{TARGET_RULE_ID},Несанкціонована зміна,smoke_detector,"
                    "ДСТУ EN 54-14:2021,6.5.2,{},99,max_grid_spacing_m,,,3.5,"
                    "https://uas.gov.ua/,verified,verified",
                ]
            )
            + "\n"
        )
        r_eng = self.client.post(
            "/api/v1/rules/import",
            content=engineer_csv.encode("utf-8"),
            headers=self._auth(self.engineer_token),
        )
        after_eng = _snapshot_rule()
        print(
            f"[SCENARIO 5 - ENGINEER RBAC] HTTP {r_eng.status_code}:",
            json.dumps(r_eng.json(), ensure_ascii=False),
        )
        print("[SCENARIO 5 - SQL AFTER]:", json.dumps(after_eng, ensure_ascii=False))
        self.assertEqual(r_eng.status_code, 403)
        self.assertEqual(r_eng.json()["detail"], "Admin access required")
        self.assertEqual(after_eng, after_valid)
        self.assertEqual(_rules_count(), 1)


if __name__ == "__main__":
    unittest.main()
