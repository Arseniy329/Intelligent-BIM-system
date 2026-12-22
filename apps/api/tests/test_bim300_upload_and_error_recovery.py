"""BIM-300 / DR-02 regression tests for PR #88 review findings:

1. P1 Upload lifecycle & recovery:
   - POST /drawings creates status='pending' (never premature 'uploaded')
   - Idempotent create via client_upload_id -> single drawing ID & storage_path
   - POST /drawings/{id}/upload-url renews signed URL for the SAME drawing
   - POST /drawings/{id}/complete-upload verifies bytes in Storage
   - POST /drawings/{id}/process rejects pending drawings with 409
2. P1 DR-02 stale rooms after failed reprocessing:
   - Failed reprocess leaves old confirmed rooms in DB while status='error'
   - Direct POST /place, POST /rooms/confirm, PATCH /rooms/{id} -> 409
3. P2 Stable public error contract for /process:
   - MemoryError -> 500 detail='MemoryError', persists error_message
   - TimeoutError -> 504 detail='TimeoutError', persists error_message
   - Unknown exception -> 500 generic detail (no leak), error_message=None
   - Successful reprocess clears error_message
"""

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


class _StatefulStorageBucket:
    """In-memory Storage bucket supporting signed URLs, size checks, and download."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.sizes: dict[str, int] = {}
        self.signed_url_calls: list[tuple[str, dict | None]] = []

    def put_bytes(self, path: str, data: bytes) -> None:
        self.objects[path] = data
        self.sizes[path] = len(data)

    def put_virtual_size(self, path: str, size: int) -> None:
        self.sizes[path] = size

    def create_signed_upload_url(self, path: str, options: dict | None = None) -> dict:
        self.signed_url_calls.append((path, options))
        seq = len(self.signed_url_calls)
        return {"signedUrl": f"https://mock.supabase.co/upload/{seq}/{path}"}

    def create_signed_url(self, path: str, expires_in: int) -> dict:
        return {
            "signedUrl": f"https://mock.supabase.co/download/{path}?exp={expires_in}"
        }

    def info(self, path: str) -> dict:
        if path not in self.sizes:
            raise FileNotFoundError(path)
        return {"name": path.rsplit("/", 1)[-1], "metadata": {"size": self.sizes[path]}}

    def download(self, path: str) -> bytes:
        if path not in self.objects:
            raise FileNotFoundError(path)
        return self.objects[path]


class _StatefulStorage:
    def __init__(self, bucket: _StatefulStorageBucket) -> None:
        self.bucket = bucket

    def from_(self, _name: str) -> _StatefulStorageBucket:
        return self.bucket


class TestUploadLifecycleAndRecovery(unittest.TestCase):
    def setUp(self) -> None:
        self.user_id = str(uuid4())
        self.drawings = FakeTable([])
        self.rooms = FakeTable([])
        self.devices = FakeTable([])
        self.rules = FakeTable([])
        self.bucket = _StatefulStorageBucket()
        self.sb = fake_supabase(
            {
                "drawings": self.drawings,
                "rooms": self.rooms,
                "devices": self.devices,
                "rules": self.rules,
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

    def _insert_default_id(self) -> None:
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

    def test_create_starts_pending_and_blocks_process_until_verified(self) -> None:
        self._insert_default_id()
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

        # Cannot process while still pending
        proc_resp = self.client.post(f"/api/v1/drawings/{drawing_id}/process")
        self.assertEqual(proc_resp.status_code, 409)

        # Cannot complete upload before bytes exist in Storage
        complete_missing = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": 128},
        )
        self.assertEqual(complete_missing.status_code, 409)
        self.assertEqual(self.drawings.rows[0]["status"], "pending")

        # Exact 50 MiB + 1 byte is rejected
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
        self.assertEqual(self.drawings.rows[0]["status"], "uploaded")

        # Idempotent retry of complete-upload
        complete_again = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": MAX_UPLOAD_FILE_SIZE_BYTES},
        )
        self.assertEqual(complete_again.status_code, 200)
        self.assertEqual(complete_again.json()["drawing"]["status"], "uploaded")

    def test_idempotent_create_and_upload_url_refresh_keep_single_drawing(self) -> None:
        self._insert_default_id()
        attempt_id = str(uuid4())

        # First create (imagine client got 504 after server committed)
        first = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": "plan.dxf",
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(first.status_code, 200)

        # Retry create with same client_upload_id -> exact same drawing & path
        second = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": "plan.dxf",
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(second.status_code, 200)
        self.assertEqual(len(self.drawings.rows), 1)
        self.assertEqual(first.json()["drawing"]["id"], second.json()["drawing"]["id"])
        self.assertEqual(
            first.json()["upload"]["path"], second.json()["upload"]["path"]
        )

        drawing_id = first.json()["drawing"]["id"]
        storage_path = first.json()["upload"]["path"]

        # Refresh signed URL after 403/expiry -> same drawing & path, new URL
        refreshed = self.client.post(f"/api/v1/drawings/{drawing_id}/upload-url")
        self.assertEqual(refreshed.status_code, 200, refreshed.text)
        self.assertEqual(len(self.drawings.rows), 1)
        self.assertEqual(refreshed.json()["drawing"]["id"], drawing_id)
        self.assertEqual(refreshed.json()["upload"]["path"], storage_path)
        self.assertNotEqual(
            refreshed.json()["upload"]["url"], second.json()["upload"]["url"]
        )

        # Once completed, upload-url refresh is rejected with 409
        self.bucket.put_bytes(storage_path, b"0\nSECTION\n")
        done = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": 10},
        )
        self.assertEqual(done.status_code, 200)
        after_done = self.client.post(f"/api/v1/drawings/{drawing_id}/upload-url")
        self.assertEqual(after_done.status_code, 409)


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
        self.bucket = _StatefulStorageBucket()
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

    def test_failed_reprocess_blocks_place_and_room_confirm_and_persists_memory_error(
        self,
    ) -> None:
        # Force MemoryError (with empty message) BEFORE rooms are deleted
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

        # DR-02: direct room confirmation endpoints are rejected with 409
        confirm_all = self.client.post(
            f"/api/v1/drawings/{self.drawing_id}/rooms/confirm"
        )
        self.assertEqual(confirm_all.status_code, 409)

        confirm_one = self.client.patch(
            f"/api/v1/rooms/{self.room_id}", json={"confirmed": True}
        )
        self.assertEqual(confirm_one.status_code, 409)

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
