"""Real Postgres + PostgREST integration proof for BIM-303 rules import.

Runs ONLY when ``RULES_DB_INTEGRATION_ENABLED=1`` (skipped in normal unit test
runs so ``CI / API Quality`` stays unaffected).

Safety guarantees (enforced before ANY INSERT, UPDATE, or DELETE):
  - Rejects ``PGHOSTADDR``, ``PGSERVICE``, ``PGSERVICEFILE``, ``PGOPTIONS``,
    and any non-loopback ``PGHOST`` / ``POSTGREST_URL`` (no redirects allowed).
  - Verifies ``PGDATABASE`` matches ``^bim_rules_test_[A-Za-z0-9_]+$`` and
    equals the expected disposable DB name.
  - Cross-checks that both direct ``psql`` and HTTP ``GET`` against
    ``POSTGREST_URL`` read the exact same run-specific provisioning marker
    token from ``public._rules_import_test_marker``.
  - NEVER runs global ``DELETE FROM public.rules;`` or ``TRUNCATE``. Cleanup
    deletes strictly the synthetic IDs created by this test run.

Architecture (zero FakeTable, zero mocked DB rows, zero dependency_overrides):
  - FastAPI ``TestClient(app)`` calls ``SUPABASE_URL=http://127.0.0.1:<port>``.
  - A minimal in-process HTTP gateway shim on ``127.0.0.1:<port>`` handles
    ONLY ``/auth/v1/user`` (returning ``auth.users.id`` + email — NO role),
    while ``get_current_user`` reads ``public.profiles`` (``role``,
    ``is_active``) from the real Postgres DB via PostgREST, and transparently
    proxies all ``/rest/v1/*`` calls to the real ``postgrest/postgrest``.
"""

from __future__ import annotations

import http.client
import json
import os
import re
import subprocess
import sys
import threading
import unittest
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

ENABLED = os.environ.get("RULES_DB_INTEGRATION_ENABLED") == "1"

ALLOWED_LOOPBACK_HOSTS = {"127.0.0.1", "localhost"}
DISPOSABLE_DB_RE = re.compile(r"^bim_rules_test_[A-Za-z0-9_]+$")
FORBIDDEN_LIBPQ_ENV_VARS = (
    "PGHOSTADDR",
    "PGSERVICE",
    "PGSERVICEFILE",
    "PGOPTIONS",
    "PGPASSFILE",
    "PGREQUIREPEER",
)

ADMIN_USER_ID = "11111111-1111-4111-8111-111111111111"
ENGINEER_USER_ID = "22222222-2222-4222-8222-222222222222"
TARGET_RULE_UUID = "33333333-3333-4333-8333-333333333333"
MIXED_EXISTING_UUID = "44444444-4444-4444-8444-444444444444"
PREEXISTING_SENTINEL_UUID = "55555555-5555-4555-8555-555555555555"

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


class SafetyGuardError(RuntimeError):
    """Raised when the disposable-DB safety guard rejects a target."""


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(  # type: ignore[override]
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        raise SafetyGuardError(
            f"Refusing HTTP redirect ({code}) from PostgREST to {newurl!r}"
        )


def _sanitized_libpq_env(env: Mapping[str, str]) -> dict[str, str]:
    clean = dict(env)
    for var in FORBIDDEN_LIBPQ_ENV_VARS:
        clean.pop(var, None)
    return clean


def _default_psql_runner(
    *,
    host: str,
    port: str,
    user: str,
    database: str,
    env: Mapping[str, str],
    sql: str,
) -> str:
    cmd = [
        "psql",
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-At",
        "-h",
        host,
        "-p",
        port,
        "-U",
        user,
        "-d",
        database,
        "-c",
        sql,
    ]
    res = subprocess.run(
        cmd,
        check=True,
        capture_output=True,
        text=True,
        env=_sanitized_libpq_env(env),
    )
    return res.stdout.strip()


def _default_http_get_json(url: str, headers: dict[str, str]) -> Any:
    opener = urllib.request.build_opener(_NoRedirectHandler())
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with opener.open(req, timeout=10) as resp:
            status = getattr(resp, "status", 200)
            if status != 200:
                raise SafetyGuardError(
                    f"Unexpected HTTP {status} reading marker from PostgREST"
                )
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise SafetyGuardError(
            f"HTTP {exc.code} reading marker from PostgREST: {url}"
        ) from exc
    except urllib.error.URLError as exc:
        raise SafetyGuardError(
            f"Failed to read marker from PostgREST: {exc.reason}"
        ) from exc


def validate_disposable_db_guard(
    env: Mapping[str, str],
    *,
    expected_db_name: str,
    expected_pg_port: str,
    expected_marker_token: str,
    expected_postgrest_port: int | None = None,
    service_role_jwt: str,
    psql_runner: Callable[..., str] = _default_psql_runner,
    http_get_json: Callable[[str, dict[str, str]], Any] = _default_http_get_json,
) -> dict[str, str]:
    """Validate that psql and PostgREST point to the SAME disposable local test DB.

    Raises ``SafetyGuardError`` before any write or cleanup if any check fails.
    """
    for var in FORBIDDEN_LIBPQ_ENV_VARS:
        val = env.get(var, "").strip()
        if val:
            raise SafetyGuardError(
                f"Forbidden libpq env override detected: {var}={val!r}"
            )

    pg_host = env.get("PGHOST", "").strip()
    if pg_host not in ALLOWED_LOOPBACK_HOSTS:
        raise SafetyGuardError(
            f"Refusing non-loopback PGHOST={pg_host!r}"
        )

    pg_port = env.get("PGPORT", "").strip()
    if pg_port != expected_pg_port:
        raise SafetyGuardError(
            f"PGPORT mismatch: got {pg_port!r}, expected {expected_pg_port!r}"
        )

    pg_user = env.get("PGUSER", "").strip()
    if not pg_user:
        raise SafetyGuardError("PGUSER must be explicitly set")

    pg_db = env.get("PGDATABASE", "").strip()
    if not DISPOSABLE_DB_RE.match(expected_db_name):
        raise SafetyGuardError(
            f"Expected DB name does not match disposable pattern: {expected_db_name!r}"
        )
    if pg_db != expected_db_name:
        raise SafetyGuardError(
            f"PGDATABASE mismatch: got {pg_db!r}, expected {expected_db_name!r}"
        )

    if not expected_marker_token:
        raise SafetyGuardError("TEST_MARKER_TOKEN must be non-empty")

    postgrest_url = env.get("POSTGREST_URL", "").strip()
    parsed = urlsplit(postgrest_url)
    if parsed.scheme != "http":
        raise SafetyGuardError(
            f"POSTGREST_URL must use http loopback, got scheme={parsed.scheme!r}"
        )
    if parsed.hostname not in ALLOWED_LOOPBACK_HOSTS:
        raise SafetyGuardError(
            f"Refusing non-loopback POSTGREST_URL host={parsed.hostname!r}"
        )
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise SafetyGuardError(
            "POSTGREST_URL must not contain userinfo, query, or fragment"
        )
    if parsed.path not in {"", "/"}:
        raise SafetyGuardError(
            f"POSTGREST_URL must point to server root, got path={parsed.path!r}"
        )
    pg_rest_port = parsed.port
    if pg_rest_port is None:
        raise SafetyGuardError("POSTGREST_URL must specify an explicit port")
    if expected_postgrest_port is not None and pg_rest_port != expected_postgrest_port:
        raise SafetyGuardError(
            f"POSTGREST_URL port mismatch: got {pg_rest_port}, "
            f"expected {expected_postgrest_port}"
        )

    # 1. Verify marker via direct SQL (psql)
    marker_sql = (
        "select json_build_object("
        "'current_db', current_database(), "
        "'marker_token', marker_token, "
        "'db_name', db_name, "
        "'commit_sha', commit_sha"
        ") from public._rules_import_test_marker where marker_id = 1"
    )
    try:
        raw_sql_marker = psql_runner(
            host=pg_host,
            port=pg_port,
            user=pg_user,
            database=pg_db,
            env=env,
            sql=marker_sql,
        )
    except Exception as exc:
        raise SafetyGuardError(
            f"Failed to query provisioning marker via SQL in {pg_db!r}: {exc}"
        ) from exc

    if not raw_sql_marker:
        raise SafetyGuardError(
            f"Provisioning marker missing in database {pg_db!r}"
        )

    sql_marker = json.loads(raw_sql_marker)
    if sql_marker.get("current_db") != expected_db_name:
        raise SafetyGuardError(
            f"SQL current_database() mismatch: {sql_marker.get('current_db')!r}"
        )
    if sql_marker.get("db_name") != expected_db_name:
        raise SafetyGuardError(
            f"SQL marker db_name mismatch: {sql_marker.get('db_name')!r}"
        )
    if sql_marker.get("marker_token") != expected_marker_token:
        raise SafetyGuardError("SQL marker_token mismatch")

    # 2. Cross-check PostgREST reads the exact same marker token
    marker_endpoint = (
        f"{postgrest_url.rstrip('/')}/_rules_import_test_marker"
        "?marker_id=eq.1&select=marker_token,db_name,commit_sha"
    )
    rest_rows = http_get_json(
        marker_endpoint,
        {
            "Authorization": f"Bearer {service_role_jwt}",
            "Accept": "application/json",
        },
    )
    if not isinstance(rest_rows, list) or len(rest_rows) != 1:
        raise SafetyGuardError(
            f"Expected exactly 1 marker row via PostgREST, got: {rest_rows!r}"
        )
    rest_marker = rest_rows[0]
    if rest_marker.get("db_name") != expected_db_name:
        raise SafetyGuardError(
            f"PostgREST marker db_name mismatch: {rest_marker.get('db_name')!r}"
        )
    if rest_marker.get("marker_token") != expected_marker_token:
        raise SafetyGuardError("PostgREST marker_token mismatch")
    if rest_marker.get("commit_sha") != sql_marker.get("commit_sha"):
        raise SafetyGuardError("SQL vs PostgREST marker commit_sha mismatch")

    return {
        "db_name": expected_db_name,
        "marker_token": expected_marker_token,
        "commit_sha": str(sql_marker.get("commit_sha") or ""),
        "postgrest_url": postgrest_url.rstrip("/"),
    }


def _sha_tag() -> str:
    raw = os.environ.get("GITHUB_SHA", "").strip()
    if raw:
        return re.sub(r"[^A-Za-z0-9]", "", raw)[:8].upper()
    res = subprocess.run(
        ["git", "rev-parse", "--short=8", "HEAD"],
        check=True,
        capture_output=True,
        text=True,
    )
    return re.sub(r"[^A-Za-z0-9]", "", res.stdout.strip())[:8].upper()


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
    """End-to-end proof against disposable Postgres + PostgREST + real RBAC."""

    gateway: ThreadingHTTPServer
    gateway_thread: threading.Thread
    admin_token: str
    engineer_token: str
    client: Any
    pg_host: str
    pg_port: str
    pg_user: str
    pg_db: str
    sha_tag: str
    target_rule_id: str
    conflict_reverse_id: str
    mixed_existing_id: str
    mixed_new_id: str
    mixed_invalid_id: str
    sentinel_rule_id: str
    guard_info: dict[str, str]

    @classmethod
    def _psql(cls, sql: str, *, database: str | None = None) -> str:
        return _default_psql_runner(
            host=cls.pg_host,
            port=cls.pg_port,
            user=cls.pg_user,
            database=database or cls.pg_db,
            env=os.environ,
            sql=sql,
        )

    @classmethod
    def _snapshot_rule(cls, rule_id: str) -> dict[str, Any] | None:
        sql = (
            "select row_to_json(t) from ("
            "select id::text, rule_id, name, value::text, threshold::text, "
            "document, clause, source_url, status, verification_status "
            f"from public.rules where rule_id = '{rule_id}'"
            ") t"
        )
        raw = cls._psql(sql)
        return dict(json.loads(raw)) if raw else None

    @classmethod
    def _synthetic_rule_ids(cls) -> tuple[str, ...]:
        return (
            cls.target_rule_id,
            cls.conflict_reverse_id,
            cls.mixed_existing_id,
            cls.mixed_new_id,
            cls.mixed_invalid_id,
        )

    @classmethod
    def _cleanup_synthetic_rows(cls) -> None:
        ids_sql = ", ".join(f"'{rid}'" for rid in cls._synthetic_rule_ids())
        cls._psql(f"delete from public.rules where rule_id in ({ids_sql});")

    @classmethod
    def setUpClass(cls) -> None:
        expected_db = os.environ["TEST_DB_NAME"]
        expected_port = os.environ.get("TEST_PG_PORT", "5432")
        expected_marker = os.environ["TEST_MARKER_TOKEN"]
        expected_rest_port = int(os.environ.get("TEST_POSTGREST_PORT", "3000"))
        service_jwt = os.environ["TEST_SERVICE_ROLE_JWT"]

        # MANDATORY SAFETY GUARD — runs before ANY DB write or cleanup.
        cls.guard_info = validate_disposable_db_guard(
            os.environ,
            expected_db_name=expected_db,
            expected_pg_port=expected_port,
            expected_marker_token=expected_marker,
            expected_postgrest_port=expected_rest_port,
            service_role_jwt=service_jwt,
        )
        print(
            "\n[GUARD OK] disposable DB verified via SQL + PostgREST:",
            json.dumps(
                {
                    "db_name": cls.guard_info["db_name"],
                    "commit_sha": cls.guard_info["commit_sha"],
                    "marker_matched": True,
                },
                ensure_ascii=False,
            ),
        )

        cls.pg_host = os.environ["PGHOST"]
        cls.pg_port = os.environ["PGPORT"]
        cls.pg_user = os.environ["PGUSER"]
        cls.pg_db = expected_db
        cls.sha_tag = _sha_tag()

        cls.target_rule_id = f"BIM303_TARGET_{cls.sha_tag}"
        cls.conflict_reverse_id = f"BIM303_CONFLICT_{cls.sha_tag}"
        cls.mixed_existing_id = f"BIM303_MIX_UPD_{cls.sha_tag}"
        cls.mixed_new_id = f"BIM303_MIX_NEW_{cls.sha_tag}"
        cls.mixed_invalid_id = f"BIM303_MIX_BAD_{cls.sha_tag}"
        cls.sentinel_rule_id = f"BIM303_SENTINEL_UNRELATED_{cls.sha_tag}"

        cls.admin_token = os.environ["TEST_ADMIN_AUTH_TOKEN"]
        cls.engineer_token = os.environ["TEST_ENGINEER_AUTH_TOKEN"]

        cls.gateway = _make_gateway_server(
            cls.guard_info["postgrest_url"],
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
        os.environ["SUPABASE_SERVICE_ROLE_KEY"] = service_jwt

        from fastapi.testclient import TestClient

        from src.core.config import get_settings
        from src.infrastructure.supabase import _get_cached_client
        from src.main import app

        get_settings.cache_clear()
        _get_cached_client.cache_clear()
        cls.client = TestClient(app)

        # Seed users/profiles and an unrelated sentinel row once.
        cls._psql(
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

            insert into public.rules (
              id, rule_id, name, device_type, document, clause, conditions,
              value, threshold, value_kind, room_types, min_height_m, max_height_m,
              source_url, status, verification_status
            ) values (
              '{PREEXISTING_SENTINEL_UUID}',
              '{cls.sentinel_rule_id}',
              'Недоторканний контрольний запис',
              'heat_detector',
              'ДБН В.2.5-56:2014',
              null,
              '{{}}'::jsonb,
              5,
              5,
              'max_grid_spacing_m',
              '{{}}'::text[],
              null,
              3.5,
              null,
              'needs_review',
              'needs_review'
            )
            on conflict (rule_id) do nothing;
            """
        )

    @classmethod
    def tearDownClass(cls) -> None:
        cls._cleanup_synthetic_rows()
        cls.gateway.shutdown()
        cls.gateway.server_close()

    def setUp(self) -> None:
        # Targeted cleanup ONLY — never global delete from public.rules.
        self._cleanup_synthetic_rows()
        self._psql(
            f"""
            insert into public.rules (
              id, rule_id, name, device_type, document, clause, conditions,
              value, threshold, value_kind, room_types, min_height_m, max_height_m,
              source_url, status, verification_status
            ) values
            (
              '{TARGET_RULE_UUID}',
              '{self.target_rule_id}',
              'Початкове правило {self.sha_tag}',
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
            ),
            (
              '{MIXED_EXISTING_UUID}',
              '{self.mixed_existing_id}',
              'Початкове змішане правило {self.sha_tag}',
              'sounder',
              'ДСТУ EN 54-14:2021',
              null,
              '{{}}'::jsonb,
              15,
              15,
              'max_grid_spacing_m',
              '{{}}'::text[],
              null,
              null,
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

    def test_real_guard_rejects_sentinel_db_and_mismatched_postgrest(self) -> None:
        sentinel_db = os.environ.get("TEST_SENTINEL_DB_NAME", "").strip()
        if not sentinel_db:
            self.skipTest("TEST_SENTINEL_DB_NAME not provided")

        sentinel_sql = (
            "select row_to_json(t) from ("
            "select id::text, rule_id, value::text, verification_status "
            "from public.rules where rule_id = 'SENTINEL_KEEP_ME'"
            ") t"
        )
        before = json.loads(self._psql(sentinel_sql, database=sentinel_db))

        # 1. Real arbitrary local DB without marker -> aborts before writes
        bad_env = dict(os.environ)
        bad_env["PGDATABASE"] = sentinel_db
        with self.assertRaises(SafetyGuardError) as ctx_db:
            validate_disposable_db_guard(
                bad_env,
                expected_db_name=sentinel_db,
                expected_pg_port=self.pg_port,
                expected_marker_token=os.environ["TEST_MARKER_TOKEN"],
                service_role_jwt=os.environ["TEST_SERVICE_ROLE_JWT"],
            )
        print("[REAL NEGATIVE 1 - NO MARKER]:", ctx_db.exception)

        # 2. PGHOSTADDR spoof -> aborts before writes
        spoof_env = dict(os.environ)
        spoof_env["PGHOSTADDR"] = "192.0.2.1"
        with self.assertRaises(SafetyGuardError) as ctx_spoof:
            validate_disposable_db_guard(
                spoof_env,
                expected_db_name=self.pg_db,
                expected_pg_port=self.pg_port,
                expected_marker_token=os.environ["TEST_MARKER_TOKEN"],
                service_role_jwt=os.environ["TEST_SERVICE_ROLE_JWT"],
            )
        print("[REAL NEGATIVE 2 - PGHOSTADDR]:", ctx_spoof.exception)

        # 3. Real HTTP PostgREST pointing to wrong marker -> aborts before writes
        class WrongMarkerHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args: Any) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802
                payload = json.dumps(
                    [
                        {
                            "marker_token": "wrong-token",
                            "db_name": self.server.db_name,  # type: ignore[attr-defined]
                            "commit_sha": "deadbeef",
                        }
                    ]
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        wrong_srv = ThreadingHTTPServer(("127.0.0.1", 0), WrongMarkerHandler)
        wrong_srv.db_name = self.pg_db  # type: ignore[attr-defined]
        wt = threading.Thread(target=wrong_srv.serve_forever, daemon=True)
        wt.start()
        try:
            wrong_port = wrong_srv.server_address[1]
            wrong_env = dict(os.environ)
            wrong_env["POSTGREST_URL"] = f"http://127.0.0.1:{wrong_port}"
            with self.assertRaises(SafetyGuardError) as ctx_rest:
                validate_disposable_db_guard(
                    wrong_env,
                    expected_db_name=self.pg_db,
                    expected_pg_port=self.pg_port,
                    expected_marker_token=os.environ["TEST_MARKER_TOKEN"],
                    expected_postgrest_port=wrong_port,
                    service_role_jwt=os.environ["TEST_SERVICE_ROLE_JWT"],
                )
            print("[REAL NEGATIVE 3 - POSTGREST MISMATCH]:", ctx_rest.exception)
        finally:
            wrong_srv.shutdown()
            wrong_srv.server_close()

        after = json.loads(self._psql(sentinel_sql, database=sentinel_db))
        self.assertEqual(after, before)
        print(
            "[REAL NEGATIVE - SENTINEL INTACT]:",
            json.dumps(after, ensure_ascii=False),
        )

    def test_full_real_postgres_postgrest_scenarios(self) -> None:
        from src.modules.placement.service import select_rule_for_room

        sentinel_before = self._snapshot_rule(self.sentinel_rule_id)
        initial = self._snapshot_rule(self.target_rule_id)
        assert sentinel_before is not None and initial is not None
        print(
            f"\n[SEED sha={self.sha_tag}] SQL snapshot:",
            json.dumps(initial, ensure_ascii=False),
        )

        # ── Scenario 1: Conflict import (both directions) as admin ────────────
        conflict_csv = (
            "\n".join(
                [
                    CSV_HEADER,
                    f"{self.target_rule_id},Конфлікт1,smoke_detector,ДБН,,{{}},5,"
                    "max_grid_spacing_m,,,3.5,,verified,needs_review",
                    f"{self.conflict_reverse_id},Конфлікт2,smoke_detector,ДБН,6.5,"
                    "{},5,max_grid_spacing_m,,,3.5,https://uas.gov.ua/,"
                    "needs_review,verified",
                ]
            )
            + "\n"
        )
        r_conflict = self.client.post(
            "/api/v1/rules/import",
            content=conflict_csv.encode("utf-8"),
            headers=self._auth(self.admin_token),
        )
        after_conflict = self._snapshot_rule(self.target_rule_id)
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
        self.assertIsNone(self._snapshot_rule(self.conflict_reverse_id))

        # ── Scenario 2: Invalid UTF-8 bytes (0xFF in name and rule_id) ────────
        bad_name = (
            CSV_HEADER
            + f"\n{self.target_rule_id},__B__,smoke_detector,ДБН,6.5,{{}},5,"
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
        after_utf8 = self._snapshot_rule(self.target_rule_id)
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

        # ── Scenario 3: Valid update with UTF-8 BOM + Cyrillic preserves UUID ─
        updated_name = f"Оновлене кириличне правило {self.sha_tag}"
        valid_csv = (
            "\n".join(
                [
                    CSV_HEADER,
                    f"{self.target_rule_id},{updated_name},smoke_detector,"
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
        after_valid = self._snapshot_rule(self.target_rule_id)
        assert after_valid is not None
        print(
            f"[SCENARIO 3 - VALID UPDATE + BOM] HTTP {r_valid.status_code}:",
            json.dumps(r_valid.json(), ensure_ascii=False),
        )
        print("[SCENARIO 3 - SQL AFTER]:", json.dumps(after_valid, ensure_ascii=False))
        self.assertEqual(r_valid.status_code, 200)
        self.assertEqual(r_valid.json()["imported"], 1)
        self.assertEqual(r_valid.json()["failed"], 0)
        self.assertEqual(after_valid["id"], TARGET_RULE_UUID)
        self.assertEqual(after_valid["name"], updated_name)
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
            self._psql("select coalesce(json_agg(r), '[]') from public.rules r")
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
                    "sha_tag": self.sha_tag,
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
                    f"{self.target_rule_id},Несанкціонована зміна,smoke_detector,"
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
        after_eng = self._snapshot_rule(self.target_rule_id)
        print(
            f"[SCENARIO 5 - ENGINEER RBAC] HTTP {r_eng.status_code}:",
            json.dumps(r_eng.json(), ensure_ascii=False),
        )
        print("[SCENARIO 5 - SQL AFTER]:", json.dumps(after_eng, ensure_ascii=False))
        self.assertEqual(r_eng.status_code, 403)
        self.assertEqual(r_eng.json()["detail"], "Admin access required")
        self.assertEqual(after_eng, after_valid)

        # ── Scenario 6: Mixed partial import in a single POST (admin) ─────────
        mixed_before = self._snapshot_rule(self.mixed_existing_id)
        assert mixed_before is not None
        mixed_new_name = f"Нове правило {self.sha_tag}"
        mixed_upd_name = f"Оновлене змішане {self.sha_tag}"
        mixed_csv = (
            "\n".join(
                [
                    CSV_HEADER,
                    # 1. new valid row
                    f"{self.mixed_new_id},{mixed_new_name},manual_call_point,"
                    "ДСТУ EN 54-14:2021,,{},30,max_grid_spacing_m,,,,,,"
                    "needs_review",
                    # 2. valid update of existing seeded row (preserves UUID)
                    f"{self.mixed_existing_id},{mixed_upd_name},sounder,"
                    "ДСТУ EN 54-14:2021,6.7.2,{},12,max_grid_spacing_m,,,,"
                    "https://uas.gov.ua/,verified,verified",
                    # 3. invalid row (status conflict)
                    f"{self.mixed_invalid_id},Невалідний рядок,smoke_detector,"
                    "ДБН,,{},5,max_grid_spacing_m,,,3.5,,verified,needs_review",
                ]
            )
            + "\n"
        )
        r_mixed = self.client.post(
            "/api/v1/rules/import",
            content=mixed_csv.encode("utf-8"),
            headers=self._auth(self.admin_token),
        )
        mixed_new_after = self._snapshot_rule(self.mixed_new_id)
        mixed_upd_after = self._snapshot_rule(self.mixed_existing_id)
        mixed_bad_after = self._snapshot_rule(self.mixed_invalid_id)
        print(
            f"[SCENARIO 6 - MIXED PARTIAL] HTTP {r_mixed.status_code}:",
            json.dumps(r_mixed.json(), ensure_ascii=False),
        )
        print(
            "[SCENARIO 6 - SQL BEFORE EXISTING]:",
            json.dumps(mixed_before, ensure_ascii=False),
        )
        print(
            "[SCENARIO 6 - SQL AFTER]:",
            json.dumps(
                {
                    "new": mixed_new_after,
                    "updated": mixed_upd_after,
                    "invalid": mixed_bad_after,
                },
                ensure_ascii=False,
            ),
        )
        self.assertEqual(r_mixed.status_code, 200)
        self.assertEqual(r_mixed.json()["total"], 3)
        self.assertEqual(r_mixed.json()["imported"], 2)
        self.assertEqual(r_mixed.json()["failed"], 1)
        self.assertEqual(
            r_mixed.json()["errors"][0]["rule_id"], self.mixed_invalid_id
        )
        self.assertIsNotNone(mixed_new_after)
        self.assertIsNotNone(mixed_upd_after)
        self.assertIsNone(mixed_bad_after)
        assert mixed_new_after is not None and mixed_upd_after is not None
        self.assertEqual(mixed_new_after["name"], mixed_new_name)
        self.assertEqual(mixed_new_after["verification_status"], "needs_review")
        self.assertEqual(mixed_upd_after["id"], MIXED_EXISTING_UUID)
        self.assertEqual(mixed_upd_after["name"], mixed_upd_name)
        self.assertEqual(float(mixed_upd_after["value"]), 12.0)
        self.assertEqual(mixed_upd_after["verification_status"], "verified")

        # Verify GET vs placement resolver agree for mixed updated sounder rule
        r_get_mixed = self.client.get(
            "/api/v1/rules",
            headers={"Authorization": f"Bearer {self.admin_token}"},
        )
        self.assertEqual(r_get_mixed.status_code, 200)
        get_mixed_item = next(
            i for i in r_get_mixed.json()["items"] if i["id"] == MIXED_EXISTING_UUID
        )
        db_rows_after = json.loads(
            self._psql("select coalesce(json_agg(r), '[]') from public.rules r")
        )
        resolved_sounder = select_rule_for_room(
            db_rows_after,
            device_type="sounder",
            room_type="office",
            room_height_m=3.0,
            value_kind="max_grid_spacing_m",
        )
        assert resolved_sounder is not None
        print(
            "[SCENARIO 6 - GET vs RESOLVER]:",
            json.dumps(
                {
                    "sha_tag": self.sha_tag,
                    "get_id": get_mixed_item["id"],
                    "get_status": get_mixed_item["status"],
                    "resolver_id": resolved_sounder.id,
                    "resolver_status": resolved_sounder.status,
                },
                ensure_ascii=False,
            ),
        )
        self.assertEqual(get_mixed_item["status"], "verified")
        self.assertEqual(resolved_sounder.status, "verified")
        self.assertEqual(resolved_sounder.id, MIXED_EXISTING_UUID)

        # Unrelated pre-existing sentinel row MUST remain untouched.
        sentinel_after = self._snapshot_rule(self.sentinel_rule_id)
        self.assertEqual(sentinel_after, sentinel_before)


if __name__ == "__main__":
    unittest.main()
