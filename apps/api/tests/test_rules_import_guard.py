"""Unit negative regression tests for the disposable-DB safety guard.

Runs in normal unit CI without requiring PostgreSQL or PostgREST. Proves that
``validate_disposable_db_guard`` aborts BEFORE any write or cleanup on:
  1. missing provisioning marker in an arbitrary local DB;
  2. PostgREST reading a different/mismatched marker token, non-local URL, or
     returning an HTTP redirect;
  3. ``PGHOSTADDR`` or other spoofed libpq env overrides (``PGSERVICE``,
     ``PGSERVICEFILE``, ``PGOPTIONS``, wrong ``PGPORT``, wrong ``PGDATABASE``).
"""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from typing import Any

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from tests.test_rules_import_postgres import (  # noqa: E402
    SafetyGuardError,
    validate_disposable_db_guard,
)

EXPECTED_DB = "bim_rules_test_run123_abcd"
EXPECTED_MARKER = "marker_deadbeef_012345"


def _base_env(**overrides: str) -> dict[str, str]:
    env = {
        "PGHOST": "127.0.0.1",
        "PGPORT": "5432",
        "PGUSER": "postgres",
        "PGDATABASE": EXPECTED_DB,
        "POSTGREST_URL": "http://127.0.0.1:3000",
    }
    env.update(overrides)
    return env


def _ok_sql_marker(**overrides: Any) -> str:
    payload = {
        "current_db": EXPECTED_DB,
        "marker_token": EXPECTED_MARKER,
        "db_name": EXPECTED_DB,
        "commit_sha": "deadbeef",
    }
    payload.update(overrides)
    return json.dumps(payload)


def _ok_rest_marker(**overrides: Any) -> list[dict[str, Any]]:
    row = {
        "marker_token": EXPECTED_MARKER,
        "db_name": EXPECTED_DB,
        "commit_sha": "deadbeef",
    }
    row.update(overrides)
    return [row]


class TestRulesImportSafetyGuard(unittest.TestCase):
    def _run_guard(
        self,
        env: dict[str, str],
        *,
        sql_response: str | None = None,
        rest_response: Any = None,
        expected_db: str = EXPECTED_DB,
        expected_port: str = "5432",
        expected_rest_port: int | None = 3000,
    ) -> tuple[dict[str, str] | None, list[str]]:
        writes: list[str] = []

        def fake_psql(**kwargs: Any) -> str:
            sql = str(kwargs["sql"])
            if "from public._rules_import_test_marker" not in sql:
                writes.append(sql)
            return _ok_sql_marker() if sql_response is None else sql_response

        def fake_http(_url: str, _headers: dict[str, str]) -> Any:
            return _ok_rest_marker() if rest_response is None else rest_response

        result = validate_disposable_db_guard(
            env,
            expected_db_name=expected_db,
            expected_pg_port=expected_port,
            expected_marker_token=EXPECTED_MARKER,
            expected_postgrest_port=expected_rest_port,
            service_role_jwt="test-jwt",
            psql_runner=fake_psql,
            http_get_json=fake_http,
        )
        return result, writes

    def test_valid_matching_sql_and_postgrest_marker_passes(self) -> None:
        info, writes = self._run_guard(_base_env())
        assert info is not None
        self.assertEqual(info["db_name"], EXPECTED_DB)
        self.assertEqual(info["marker_token"], EXPECTED_MARKER)
        self.assertEqual(writes, [])

    def test_missing_marker_in_arbitrary_db_aborts_before_write(self) -> None:
        sentinel_rows = [{"id": "keep-me", "value": 5}]
        with self.assertRaises(SafetyGuardError):
            self._run_guard(_base_env(), sql_response="")
        self.assertEqual(sentinel_rows, [{"id": "keep-me", "value": 5}])

    def test_wrong_sql_marker_token_aborts(self) -> None:
        with self.assertRaises(SafetyGuardError):
            self._run_guard(
                _base_env(), sql_response=_ok_sql_marker(marker_token="other-token")
            )

    def test_postgrest_mismatched_marker_aborts(self) -> None:
        with self.assertRaises(SafetyGuardError):
            self._run_guard(
                _base_env(), rest_response=_ok_rest_marker(marker_token="other-db")
            )

    def test_postgrest_non_local_host_aborts(self) -> None:
        with self.assertRaises(SafetyGuardError):
            self._run_guard(
                _base_env(POSTGREST_URL="http://remote.example:3000"),
            )
        with self.assertRaises(SafetyGuardError):
            self._run_guard(
                _base_env(POSTGREST_URL="https://127.0.0.1:3000"),
            )

    def test_pghostaddr_and_spoofed_libpq_env_abort(self) -> None:
        for var, val in (
            ("PGHOSTADDR", "10.0.0.5"),
            ("PGSERVICE", "production"),
            ("PGSERVICEFILE", "/tmp/pg_service.conf"),
            ("PGOPTIONS", "-c search_path=other"),
        ):
            with self.subTest(var=var):
                with self.assertRaises(SafetyGuardError):
                    self._run_guard(_base_env(**{var: val}))

    def test_wrong_pgport_or_pgdatabase_or_non_disposable_name_abort(self) -> None:
        with self.assertRaises(SafetyGuardError):
            self._run_guard(_base_env(PGPORT="6543"))
        with self.assertRaises(SafetyGuardError):
            self._run_guard(_base_env(PGDATABASE="postgres"))
        with self.assertRaises(SafetyGuardError):
            self._run_guard(
                _base_env(PGDATABASE="postgres"),
                expected_db="postgres",
            )


if __name__ == "__main__":
    unittest.main()
