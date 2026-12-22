"""BIM-300 / DR-02 regression tests for PR #88 review findings:

1. P1 Upload immutability & recovery:
   - Write-once signed URLs (never upsert) protect accepted originals
   - Two distinct synthetic DXF files: stale URL / replay cannot overwrite
     accepted bytes (SHA-256 verified) and replay returns upload=None
   - Idempotent create via client_upload_id -> single drawing ID & path
   - POST /drawings/{id}/upload-url renews URL for pending without bytes
   - POST /drawings/{id}/complete-upload verifies Storage bytes (50 MiB)
2. P1 Rollout compatibility (separate Web & API deploys):
   - Old Web + New API: PUT without /complete-upload reconciles on GET/process
   - Legacy status='uploaded' without Storage object demotes to pending
3. P1 DR-02 stale rooms after failed reprocessing:
   - Failed reprocess blocks /place, /rooms/confirm, PATCH/POST/DELETE rooms
4. P2 Stable public error contract for /process:
   - MemoryError / TimeoutError persist public codes; unknown hides details
"""

import hashlib
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

os.environ.setdefault("SUPABASE_URL", "https://mock.supabase.co")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "mock-service-role-key")

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from src.core.auth import CurrentUser, get_current_user  # noqa: E402
from src.infrastructure.supabase import get_supabase_client  # noqa: E402
from src.main import app  # noqa: E402
from src.modules.drawings.schemas import MAX_UPLOAD_FILE_SIZE_BYTES  # noqa: E402
from tests.fakes import FakeTable, fake_supabase  # noqa: E402

FIXTURES_DIR = API_DIR / "tests" / "fixtures" / "test_drawing_dxf"


class _ImmutableStorageBucket:
    """In-memory Storage bucket mirroring Supabase write-once signed uploads."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.sizes: dict[str, int] = {}
        self.signed_url_calls: list[str] = []
        self.signed_url_targets: dict[str, str] = {}

    def put_via_signed_url(self, signed_url: str, data: bytes) -> tuple[int, dict]:
        """Simulate Supabase Storage PUT (write-once; returns 400 + statusCode 409)."""
        path = self.signed_url_targets[signed_url]
        if path in self.objects or path in self.sizes:
            return (
                400,
                {
                    "statusCode": "409",
                    "error": "Duplicate",
                    "message": "The resource already exists",
                },
            )
        self.objects[path] = data
        self.sizes[path] = len(data)
        return (200, {"Key": path})

    def put_bytes(self, path: str, data: bytes) -> None:
        self.objects[path] = data
        self.sizes[path] = len(data)

    def put_virtual_size(self, path: str, size: int) -> None:
        self.sizes[path] = size

    def create_signed_upload_url(self, path: str) -> dict:
        # Strict 1-arg signature: fails if caller attempts to pass upsert options.
        self.signed_url_calls.append(path)
        seq = len(self.signed_url_calls)
        url = f"https://mock.supabase.co/upload/{seq}/{path}"
        self.signed_url_targets[url] = path
        return {"signedUrl": url}

    def create_signed_url(self, path: str, expires_in: int) -> dict:
        return {
            "signedUrl": f"https://mock.supabase.co/download/{path}?exp={expires_in}"
        }

    def info(self, path: str) -> dict:
        if path not in self.sizes:
            raise FileNotFoundError(f"404 Object not found: {path}")
        return {
            "name": path.rsplit("/", 1)[-1],
            "metadata": {"size": self.sizes[path]},
        }

    def list(self, folder: str, options: dict | None = None) -> list[dict]:
        prefix = f"{folder}/" if folder else ""
        search = (options or {}).get("search")
        results: list[dict] = []
        for path, size in self.sizes.items():
            if not path.startswith(prefix):
                continue
            name = path[len(prefix) :]
            if "/" in name:
                continue
            if search and name != search:
                continue
            results.append({"name": name, "metadata": {"size": size}})
        return results

    def download(self, path: str) -> bytes:
        if path not in self.objects:
            raise FileNotFoundError(f"404 Object not found: {path}")
        return self.objects[path]


class _StatefulStorage:
    def __init__(self, bucket: _ImmutableStorageBucket) -> None:
        self.bucket = bucket

    def from_(self, _name: str) -> _ImmutableStorageBucket:
        return self.bucket


class TestUploadLifecycleImmutabilityAndRollout(unittest.TestCase):
    def setUp(self) -> None:
        self.user_id = str(uuid4())
        self.drawings = FakeTable([])
        self.rooms = FakeTable([])
        self.devices = FakeTable([])
        self.rules = FakeTable([])
        self.bucket = _ImmutableStorageBucket()
        self.sb = fake_supabase(
            {
                "drawings": self.drawings,
                "rooms": self.rooms,
                "devices": self.devices,
                "rules": self.rules,
                "exits": FakeTable([]),
                "passages": FakeTable([]),
                "room_zones": FakeTable([]),
                "findings": FakeTable([]),
            }
        )
        self.sb.storage = _StatefulStorage(self.bucket)
        self._install_default_drawing_id()

        app.dependency_overrides.clear()
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id=self.user_id, email="engineer@example.com", role="engineer"
        )
        app.dependency_overrides[get_supabase_client] = lambda: self.sb
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()

    def _install_default_drawing_id(self) -> None:
        orig_insert = self.drawings.insert

        def insert_with_defaults(payload):
            if isinstance(payload, dict):
                payload = {
                    "id": str(uuid4()),
                    "created_at": "2026-12-22T09:00:00Z",
                    **payload,
                }
            return orig_insert(payload)

        self.drawings.insert = insert_with_defaults  # type: ignore[method-assign]

    def test_create_starts_pending_and_enforces_50mib_boundary(self) -> None:
        attempt_id = str(uuid4())
        create_resp = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": "floor.dxf",
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(create_resp.status_code, 200, create_resp.text)
        body = create_resp.json()
        drawing_id = body["drawing"]["id"]
        storage_path = body["upload"]["path"]

        self.assertEqual(body["drawing"]["status"], "pending")
        self.assertEqual(len(self.drawings.rows), 1)

        # GET before PUT stays pending and hides source_download_url
        detail = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail.json()["status"], "pending")
        self.assertIsNone(detail.json()["source_download_url"])

        # Cannot process while still pending without bytes
        proc_resp = self.client.post(f"/api/v1/drawings/{drawing_id}/process")
        self.assertEqual(proc_resp.status_code, 409)

        # Cannot complete upload before bytes exist in Storage
        complete_missing = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": 128},
        )
        self.assertEqual(complete_missing.status_code, 409)
        self.assertEqual(self.drawings.rows[0]["status"], "pending")

        # 50 MiB + 1 byte is rejected
        self.bucket.put_virtual_size(storage_path, MAX_UPLOAD_FILE_SIZE_BYTES + 1)
        complete_oversized = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload"
        )
        self.assertEqual(complete_oversized.status_code, 413)
        self.assertEqual(self.drawings.rows[0]["status"], "pending")

        # Exact 50 MiB succeeds and transitions pending -> uploaded
        self.bucket.put_virtual_size(storage_path, MAX_UPLOAD_FILE_SIZE_BYTES)
        complete_exact = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": MAX_UPLOAD_FILE_SIZE_BYTES},
        )
        self.assertEqual(complete_exact.status_code, 200, complete_exact.text)
        self.assertEqual(complete_exact.json()["drawing"]["status"], "uploaded")

        # Idempotent retry of complete-upload verifies matching size
        complete_again = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": MAX_UPLOAD_FILE_SIZE_BYTES},
        )
        self.assertEqual(complete_again.status_code, 200)

        # Mismatched expected size on already-uploaded drawing is rejected
        complete_mismatch = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": 1234},
        )
        self.assertEqual(complete_mismatch.status_code, 409)

    def test_accepted_original_is_immutable_across_two_different_dxfs(self) -> None:
        """Two synthetic DXFs: stale URL & replay cannot overwrite accepted bytes."""
        dxf_a = (FIXTURES_DIR / "01_simple_rooms_mm.dxf").read_bytes()
        dxf_b = (FIXTURES_DIR / "02_cafe_office_plan_mm.dxf").read_bytes()
        hash_a = hashlib.sha256(dxf_a).hexdigest()
        self.assertNotEqual(hash_a, hashlib.sha256(dxf_b).hexdigest())

        attempt_id = str(uuid4())
        first = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": "plan.dxf",
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(first.status_code, 200)
        drawing_id = first.json()["drawing"]["id"]
        storage_path = first.json()["upload"]["path"]
        first_signed_url = first.json()["upload"]["url"]

        # Refresh signed URL while pending (before any bytes uploaded) -> same ID/path
        refreshed = self.client.post(f"/api/v1/drawings/{drawing_id}/upload-url")
        self.assertEqual(refreshed.status_code, 200)
        self.assertEqual(refreshed.json()["drawing"]["id"], drawing_id)
        self.assertEqual(refreshed.json()["upload"]["path"], storage_path)
        second_signed_url = refreshed.json()["upload"]["url"]

        # Upload DXF A via refreshed URL -> complete -> process
        put_status, _ = self.bucket.put_via_signed_url(second_signed_url, dxf_a)
        self.assertEqual(put_status, 200)

        done = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": len(dxf_a)},
        )
        self.assertEqual(done.status_code, 200)
        self.assertEqual(done.json()["drawing"]["status"], "uploaded")

        proc = self.client.post(f"/api/v1/drawings/{drawing_id}/process")
        self.assertEqual(proc.status_code, 200, proc.text)
        rooms_after_a = len(self.rooms.rows)
        self.assertGreater(rooms_after_a, 0)

        # Replay POST /drawings with same client_upload_id -> NO upload URL granted!
        replay = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": "plan.dxf",
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(len(self.drawings.rows), 1)
        self.assertEqual(replay.json()["drawing"]["id"], drawing_id)
        self.assertIsNone(replay.json()["upload"])

        # Refresh upload-url after acceptance -> rejected 409
        refresh_after = self.client.post(f"/api/v1/drawings/{drawing_id}/upload-url")
        self.assertEqual(refresh_after.status_code, 409)

        # Stale earlier signed URL CANNOT overwrite DXF A with DXF B
        overwrite_status, overwrite_body = self.bucket.put_via_signed_url(
            first_signed_url, dxf_b
        )
        self.assertEqual(overwrite_status, 400)
        self.assertEqual(overwrite_body["statusCode"], "409")

        # Stored bytes still match DXF A's SHA-256 and rooms remain untouched
        stored_hash = hashlib.sha256(self.bucket.download(storage_path)).hexdigest()
        self.assertEqual(stored_hash, hash_a)
        self.assertEqual(len(self.rooms.rows), rooms_after_a)

    def test_old_web_without_complete_upload_reconciles_on_get_and_process(
        self,
    ) -> None:
        """Rollout: old web client (no client_upload_id, no /complete-upload)."""
        dxf_bytes = (FIXTURES_DIR / "01_simple_rooms_mm.dxf").read_bytes()

        create_resp = self.client.post(
            "/api/v1/drawings",
            json={"original_file_name": "legacy-tab.dxf", "units": "mm"},
        )
        self.assertEqual(create_resp.status_code, 200)
        drawing_id = create_resp.json()["drawing"]["id"]
        signed_url = create_resp.json()["upload"]["url"]
        self.assertEqual(create_resp.json()["drawing"]["status"], "pending")

        # Old client PUTs directly to Storage and navigates without /complete-upload
        put_status, _ = self.bucket.put_via_signed_url(signed_url, dxf_bytes)
        self.assertEqual(put_status, 200)

        # GET verifies bytes in Storage and promotes pending -> uploaded
        detail = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail.json()["status"], "uploaded")
        self.assertIsNotNone(detail.json()["source_download_url"])

        # Subsequent /process succeeds normally
        proc = self.client.post(f"/api/v1/drawings/{drawing_id}/process")
        self.assertEqual(proc.status_code, 200, proc.text)

    def test_legacy_uploaded_row_without_storage_object_demotes_to_pending(
        self,
    ) -> None:
        """Existing legacy uploaded row whose Storage PUT failed never claims ready."""
        drawing_id = str(uuid4())
        self.drawings.rows.append(
            {
                "id": drawing_id,
                "owner_id": self.user_id,
                "original_file_name": "orphan.dxf",
                "storage_path": f"{self.user_id}/{drawing_id}/orphan.dxf",
                "units": "mm",
                "status": "uploaded",
                "created_at": "2026-12-01T00:00:00Z",
            }
        )

        detail = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail.json()["status"], "pending")
        self.assertIsNone(detail.json()["source_download_url"])

        proc = self.client.post(f"/api/v1/drawings/{drawing_id}/process")
        self.assertEqual(proc.status_code, 409)

    def test_reconcile_and_complete_fail_closed_when_db_update_rejected(self) -> None:
        """Storage has bytes, but DB UPDATE fails -> 503, never fake uploaded."""
        drawing_id = str(uuid4())
        storage_path = f"{self.user_id}/{drawing_id}/plan.dxf"
        dxf_bytes = (FIXTURES_DIR / "01_simple_rooms_mm.dxf").read_bytes()
        self.drawings.rows.append(
            {
                "id": drawing_id,
                "owner_id": self.user_id,
                "original_file_name": "plan.dxf",
                "storage_path": storage_path,
                "units": "mm",
                "status": "pending",
                "created_at": "2026-12-22T09:00:00Z",
            }
        )
        self.bucket.put_bytes(storage_path, dxf_bytes)

        orig_execute = self.drawings.execute

        def failing_update_execute():
            if self.drawings._operation == "update":
                self.drawings._reset()
                raise RuntimeError("simulated DB write outage")
            return orig_execute()

        self.drawings.execute = failing_update_execute  # type: ignore[method-assign]

        # Reconcile on GET fails with 503 (never returns fake uploaded)
        get_fail = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(get_fail.status_code, 503)
        self.assertEqual(self.drawings.rows[0]["status"], "pending")

        # complete-upload fails with 503 (never returns fake uploaded)
        complete_fail = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": len(dxf_bytes)},
        )
        self.assertEqual(complete_fail.status_code, 503)
        self.assertEqual(self.drawings.rows[0]["status"], "pending")

        # Restore execute, simulate 0-row no-op UPDATE while row remains pending
        def zero_row_update_execute():
            if self.drawings._operation == "update":
                self.drawings._reset()
                from unittest.mock import MagicMock

                return MagicMock(data=[])
            return orig_execute()

        self.drawings.execute = zero_row_update_execute  # type: ignore[method-assign]
        get_noop = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(get_noop.status_code, 503)
        self.assertEqual(self.drawings.rows[0]["status"], "pending")

        complete_noop = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": len(dxf_bytes)},
        )
        self.assertEqual(complete_noop.status_code, 503)
        self.assertEqual(self.drawings.rows[0]["status"], "pending")

        # Also test legacy demote fails closed on DB error
        self.drawings.rows[0]["status"] = "uploaded"
        self.bucket.objects.clear()
        self.bucket.sizes.clear()
        self.drawings.execute = failing_update_execute  # type: ignore[method-assign]
        demote_fail = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(demote_fail.status_code, 503)

    def test_reconcile_cas_never_downgrades_concurrent_processing_or_processed(
        self,
    ) -> None:
        """Concurrent transition between SELECT and CAS UPDATE is preserved."""
        for concurrent_status in ("processing", "processed"):
            drawing_id = str(uuid4())
            storage_path = f"{self.user_id}/{drawing_id}/plan.dxf"
            dxf_bytes = (FIXTURES_DIR / "01_simple_rooms_mm.dxf").read_bytes()
            row = {
                "id": drawing_id,
                "owner_id": self.user_id,
                "original_file_name": "plan.dxf",
                "storage_path": storage_path,
                "units": "mm",
                "status": "pending",
                "created_at": "2026-12-22T09:00:00Z",
            }
            self.drawings.rows.append(row)
            self.bucket.put_bytes(storage_path, dxf_bytes)

            orig_execute = self.drawings.execute
            raced = {"done": False}

            def racing_execute(
                _orig=orig_execute,
                _row=row,
                _target=concurrent_status,
                _raced=raced,
            ):
                # Right before CAS UPDATE executes, simulate another request
                # advancing the row to processing/processed.
                if self.drawings._operation == "update" and not _raced["done"]:
                    _raced["done"] = True
                    _row["status"] = _target
                return _orig()

            self.drawings.execute = racing_execute  # type: ignore[method-assign]
            try:
                resp = self.client.get(f"/api/v1/drawings/{drawing_id}")
                self.assertEqual(resp.status_code, 200, resp.text)
                # DB status was NOT downgraded back to 'uploaded'
                self.assertEqual(row["status"], concurrent_status)
                self.assertEqual(resp.json()["drawing"]["status"], concurrent_status)
            finally:
                self.drawings.execute = orig_execute  # type: ignore[method-assign]

    def test_staging_smoke_guard_fails_closed_for_missing_or_prod_env(self) -> None:
        from tests.test_smoke_bim300_upload_staging import (
            _validate_isolated_staging_env,
        )

        # Missing opt-in
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(RuntimeError):
                _validate_isolated_staging_env()

        # Production project ref explicitly blocked
        with patch.dict(
            os.environ,
            {
                "BIM_STAGING_ENV": "staging",
                "SUPABASE_URL": "https://prodref.supabase.co",
                "SUPABASE_SERVICE_ROLE_KEY": "k",
                "SMOKE_OWNER_ID": str(uuid4()),
                "SMOKE_ALLOWED_PROJECT_REF": "prodref",
                "BIM_PROD_PROJECT_REF": "prodref",
            },
            clear=True,
        ):
            with self.assertRaises(RuntimeError):
                _validate_isolated_staging_env()

        # Unlisted project ref blocked
        with patch.dict(
            os.environ,
            {
                "BIM_STAGING_ENV": "staging",
                "SUPABASE_URL": "https://other.supabase.co",
                "SUPABASE_SERVICE_ROLE_KEY": "k",
                "SMOKE_OWNER_ID": str(uuid4()),
                "SMOKE_ALLOWED_PROJECT_REF": "stagingref",
            },
            clear=True,
        ):
            with self.assertRaises(RuntimeError):
                _validate_isolated_staging_env()


class TestDR02AndProcessErrorContract(unittest.TestCase):
    def setUp(self) -> None:
        self.user_id = str(uuid4())
        self.drawing_id = str(uuid4())
        self.room_id = str(uuid4())
        self.storage_path = f"{self.user_id}/{self.drawing_id}/plan.dxf"
        self.drawings = FakeTable(
            [
                {
                    "id": self.drawing_id,
                    "owner_id": self.user_id,
                    "original_file_name": "plan.dxf",
                    "storage_path": self.storage_path,
                    "units": "mm",
                    "resolved_units": "mm",
                    "status": "processed",
                    "error_message": None,
                    "created_at": "2026-12-22T09:00:00Z",
                }
            ]
        )
        self.rooms = FakeTable(
            [
                {
                    "id": self.room_id,
                    "drawing_id": self.drawing_id,
                    "name": "Office 1",
                    "type": "office",
                    "height": 3.0,
                    "area": 25.0,
                    "polygon": [
                        {"x": 0, "y": 0},
                        {"x": 5, "y": 0},
                        {"x": 5, "y": 5},
                        {"x": 0, "y": 5},
                    ],
                    "source": "fire_rooms",
                    "confirmed": True,
                }
            ]
        )
        self.devices = FakeTable([])
        self.rules = FakeTable(
            [
                {
                    "id": str(uuid4()),
                    "rule_id": "R-1",
                    "name": "Smoke",
                    "device_type": "smoke_detector",
                    "value_kind": "max_grid_spacing_m",
                    "value": 9.0,
                    "verification_status": "verified",
                }
            ]
        )
        self.bucket = _ImmutableStorageBucket()
        fixture_path = FIXTURES_DIR / "01_simple_rooms_mm.dxf"
        self.bucket.put_bytes(self.storage_path, fixture_path.read_bytes())

        self.sb = fake_supabase(
            {
                "drawings": self.drawings,
                "rooms": self.rooms,
                "devices": self.devices,
                "rules": self.rules,
                "room_zones": FakeTable([]),
                "exits": FakeTable([]),
                "passages": FakeTable([]),
                "findings": FakeTable([]),
            }
        )
        self.sb.storage = _StatefulStorage(self.bucket)

        app.dependency_overrides.clear()
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id=self.user_id, email="engineer@example.com", role="engineer"
        )
        app.dependency_overrides[get_supabase_client] = lambda: self.sb
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()

    def test_failed_reprocess_blocks_place_confirm_and_manual_room_mutations(
        self,
    ) -> None:
        with patch(
            "src.modules.drawings.router.parse_dxf_rooms_with_scale",
            side_effect=MemoryError(),
        ):
            proc = self.client.post(f"/api/v1/drawings/{self.drawing_id}/process")

        self.assertEqual(proc.status_code, 500)
        self.assertEqual(proc.json()["detail"], "MemoryError")

        # Stale confirmed rooms remain in DB; status='error', error_message set
        self.assertEqual(len(self.rooms.rows), 1)
        self.assertEqual(self.drawings.rows[0]["status"], "error")
        self.assertEqual(self.drawings.rows[0]["error_message"], "MemoryError")

        # GET /drawings/{id} surfaces status='error' and errorMessage='MemoryError'
        detail = self.client.get(f"/api/v1/drawings/{self.drawing_id}")
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertEqual(detail.json()["drawing"]["status"], "error")
        self.assertEqual(detail.json()["drawing"]["errorMessage"], "MemoryError")

        # DR-02: direct POST /place is rejected with 409 on stale rooms
        place = self.client.post(f"/api/v1/drawings/{self.drawing_id}/place")
        self.assertEqual(place.status_code, 409)

        # DR-02: direct room confirmation, manual creation, edit, delete -> 409
        confirm_all = self.client.post(
            f"/api/v1/drawings/{self.drawing_id}/rooms/confirm"
        )
        self.assertEqual(confirm_all.status_code, 409)

        confirm_one = self.client.patch(
            f"/api/v1/rooms/{self.room_id}", json={"confirmed": True}
        )
        self.assertEqual(confirm_one.status_code, 409)

        create_manual = self.client.post(
            f"/api/v1/drawings/{self.drawing_id}/rooms",
            json={
                "name": "Manual room",
                "polygon": [
                    {"x": 0, "y": 0},
                    {"x": 4, "y": 0},
                    {"x": 4, "y": 4},
                ],
            },
        )
        self.assertEqual(create_manual.status_code, 409)

        delete_one = self.client.delete(f"/api/v1/rooms/{self.room_id}")
        self.assertEqual(delete_one.status_code, 409)

    def test_timeout_and_unknown_exceptions_use_public_contract_without_leaks(
        self,
    ) -> None:
        with patch(
            "src.modules.drawings.router.parse_dxf_rooms_with_scale",
            side_effect=TimeoutError("internal worker socket timed out"),
        ):
            timeout_resp = self.client.post(
                f"/api/v1/drawings/{self.drawing_id}/process"
            )
        self.assertEqual(timeout_resp.status_code, 504)
        self.assertEqual(timeout_resp.json()["detail"], "TimeoutError")
        self.assertEqual(self.drawings.rows[0]["error_message"], "TimeoutError")

        with patch(
            "src.modules.drawings.router.parse_dxf_rooms_with_scale",
            side_effect=RuntimeError("SECRET_DB_PASSWORD /tmp/internal.dxf"),
        ):
            unknown_resp = self.client.post(
                f"/api/v1/drawings/{self.drawing_id}/process"
            )
        self.assertEqual(unknown_resp.status_code, 500)
        self.assertEqual(unknown_resp.json()["detail"], "Drawing processing failed")
        self.assertNotIn("SECRET_DB_PASSWORD", unknown_resp.text)
        self.assertIsNone(self.drawings.rows[0]["error_message"])

    def test_successful_reprocess_clears_previous_error_message(self) -> None:
        self.drawings.rows[0]["status"] = "error"
        self.drawings.rows[0]["error_message"] = "MemoryError"

        resp = self.client.post(f"/api/v1/drawings/{self.drawing_id}/process")
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(self.drawings.rows[0]["status"], "processing")
        self.assertIsNone(self.drawings.rows[0]["error_message"])


if __name__ == "__main__":
    unittest.main()
