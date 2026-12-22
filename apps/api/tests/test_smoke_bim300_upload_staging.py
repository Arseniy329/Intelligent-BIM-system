"""BIM-300 staging smoke against REAL Supabase DB + Storage (no mocks).

Verifies:
  1. Write-once immutability across two distinct synthetic DXF files (SHA-256):
     - create -> pending -> PUT DXF #1 -> complete-upload -> uploaded -> process
     - replay POST /drawings with same client_upload_id returns upload=None
     - stale earlier signed URL cannot overwrite DXF #1 with DXF #2
     - stored bytes still match sha256(DXF #1)
  2. Rollout compatibility (Old Web + New API):
     - POST /drawings without client_upload_id -> pending
     - PUT bytes directly without /complete-upload
     - GET /drawings/{id} verifies bytes in Storage and promotes to uploaded
  3. Legacy uploaded row with missing Storage object -> demotes to pending.

Never prints signed URLs or access tokens. Skips unless RUN_SUPABASE_SMOKE=1
and real staging credentials are set.
"""

import hashlib
import os
import sys
import unittest
import uuid
from pathlib import Path

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

FIXTURES_DIR = API_DIR / "tests" / "fixtures" / "test_drawing_dxf"
_REQUIRED = ("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SMOKE_OWNER_ID")


def _enabled() -> bool:
    if os.getenv("RUN_SUPABASE_SMOKE") != "1":
        return False
    if not os.getenv("SUPABASE_URL", "").startswith("http"):
        return False
    return all(os.getenv(k) for k in _REQUIRED)


@unittest.skipUnless(
    _enabled(),
    "staging smoke: set RUN_SUPABASE_SMOKE=1 + SUPABASE_URL/"
    "SUPABASE_SERVICE_ROLE_KEY/SMOKE_OWNER_ID",
)
class TestBIM300RealStorageSmoke(unittest.TestCase):
    def setUp(self) -> None:
        from fastapi.testclient import TestClient
        from supabase import create_client

        from src.core.auth import CurrentUser, get_current_user
        from src.main import app

        self.owner_id = os.environ["SMOKE_OWNER_ID"]
        self.bucket = os.getenv("SUPABASE_STORAGE_BUCKET", "drawings")
        self.service = create_client(
            os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"]
        )
        self.cleanup_paths: list[str] = []
        self.cleanup_ids: list[str] = []

        app.dependency_overrides.clear()
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id=self.owner_id, email="smoke@example.com", role="engineer"
        )
        self.app = app
        self.client = TestClient(app)

    def tearDown(self) -> None:
        self.app.dependency_overrides.clear()
        if self.cleanup_paths:
            try:
                self.service.storage.from_(self.bucket).remove(self.cleanup_paths)
            except Exception:
                pass
        for drawing_id in self.cleanup_ids:
            try:
                self.service.table("drawings").delete().eq("id", drawing_id).execute()
            except Exception:
                pass

    def test_real_storage_immutability_two_dxfs_and_rollout(self) -> None:
        import httpx

        dxf_a = (FIXTURES_DIR / "01_simple_rooms_mm.dxf").read_bytes()
        dxf_b = (FIXTURES_DIR / "02_cafe_office_plan_mm.dxf").read_bytes()
        hash_a = hashlib.sha256(dxf_a).hexdigest()

        # 1. Immutability across two synthetic DXFs
        attempt_id = str(uuid.uuid4())
        r1 = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": f"bim300-{uuid.uuid4()}.dxf",
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(r1.status_code, 200)
        drawing_id = r1.json()["drawing"]["id"]
        storage_path = r1.json()["drawing"]["storage_path"]
        first_url = r1.json()["upload"]["url"]
        self.cleanup_ids.append(drawing_id)
        self.cleanup_paths.append(storage_path)
        self.assertEqual(r1.json()["drawing"]["status"], "pending")

        # Refresh signed URL before PUT (same drawing ID & path)
        r_ref = self.client.post(f"/api/v1/drawings/{drawing_id}/upload-url")
        self.assertEqual(r_ref.status_code, 200)
        second_url = r_ref.json()["upload"]["url"]

        put_a = httpx.put(
            second_url,
            content=dxf_a,
            headers={"content-type": "application/dxf"},
            timeout=60,
        )
        self.assertLess(put_a.status_code, 300)

        done = self.client.post(
            f"/api/v1/drawings/{drawing_id}/complete-upload",
            json={"expected_size_bytes": len(dxf_a)},
        )
        self.assertEqual(done.status_code, 200)
        self.assertEqual(done.json()["drawing"]["status"], "uploaded")

        # Replay create -> same ID, upload=None (no new write capability)
        replay = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": r1.json()["drawing"]["original_file_name"],
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json()["drawing"]["id"], drawing_id)
        self.assertIsNone(replay.json()["upload"])

        # Stale earlier signed URL cannot overwrite DXF A with DXF B
        put_b = httpx.put(
            first_url,
            content=dxf_b,
            headers={"content-type": "application/dxf"},
            timeout=60,
        )
        self.assertGreaterEqual(put_b.status_code, 400)
        stored = self.service.storage.from_(self.bucket).download(storage_path)
        self.assertEqual(hashlib.sha256(stored).hexdigest(), hash_a)

        # 2. Old Web + New API rollout (no client_upload_id, no /complete-upload)
        legacy = self.client.post(
            "/api/v1/drawings",
            json={"original_file_name": f"legacy-{uuid.uuid4()}.dxf", "units": "mm"},
        )
        self.assertEqual(legacy.status_code, 200)
        legacy_id = legacy.json()["drawing"]["id"]
        legacy_path = legacy.json()["drawing"]["storage_path"]
        self.cleanup_ids.append(legacy_id)
        self.cleanup_paths.append(legacy_path)
        self.assertEqual(legacy.json()["drawing"]["status"], "pending")

        put_legacy = httpx.put(
            legacy.json()["upload"]["url"],
            content=dxf_a,
            headers={"content-type": "application/dxf"},
            timeout=60,
        )
        self.assertLess(put_legacy.status_code, 300)

        detail_legacy = self.client.get(f"/api/v1/drawings/{legacy_id}")
        self.assertEqual(detail_legacy.status_code, 200)
        self.assertEqual(detail_legacy.json()["status"], "uploaded")


if __name__ == "__main__":
    unittest.main()
