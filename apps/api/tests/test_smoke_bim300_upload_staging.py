"""BIM-300 staging smoke against REAL isolated Supabase DB + Storage (no mocks).

Verifies:
  1. Write-once immutability across two distinct synthetic DXF files (SHA-256):
     - create -> pending -> upload-url -> PUT DXF #1 -> complete-upload -> uploaded
     - POST /process -> captures extracted rooms
     - replay POST /drawings with same client_upload_id returns upload=None
     - stale earlier signed URL cannot overwrite DXF #1 with DXF #2
     - stored bytes still match sha256(DXF #1) and rooms remain unchanged
  2. Rollout compatibility (Old Web + New API):
     - POST /drawings without client_upload_id -> pending
     - PUT bytes directly without /complete-upload
     - GET /drawings/{id} verifies bytes in Storage and promotes to uploaded
     - POST /process succeeds
  3. Legacy uploaded row with missing Storage object:
     - GET /drawings/{id} demotes to pending (source_download_url is None)
     - POST /process returns 409

Safety guard (fail-closed when RUN_SUPABASE_SMOKE=1):
  - Skipped ONLY when RUN_SUPABASE_SMOKE != "1" (CI / normal local runs).
  - When RUN_SUPABASE_SMOKE == "1", FAILS immediately unless ALL staging opt-in
    variables are explicitly set and match an isolated non-prod project:
      BIM_STAGING_ENV=staging
      SUPABASE_URL=https://<ref>.supabase.co  (or http://127.0.0.1:...)
      SUPABASE_SERVICE_ROLE_KEY=<key>
      SMOKE_OWNER_ID=<synthetic-profile-uuid>
      SMOKE_ALLOWED_PROJECT_REF=<ref>  (or "localhost" / "127.0.0.1")
      (optional) BIM_PROD_PROJECT_REF=<prod-ref>  (explicitly rejected)

Never prints signed URLs or access tokens.
"""

import hashlib
import os
import subprocess
import sys
import unittest
import uuid
from pathlib import Path
from urllib.parse import urlsplit

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

FIXTURES_DIR = API_DIR / "tests" / "fixtures" / "test_drawing_dxf"
_SMOKE_REQUESTED = os.getenv("RUN_SUPABASE_SMOKE") == "1"


def _git_sha() -> str:
    try:
        out = subprocess.check_output(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=API_DIR,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        return out.strip()
    except Exception:
        return "unknown"


def _validate_isolated_staging_env() -> tuple[str, str, str, str]:
    """Fail-closed validation of isolated staging target when smoke is requested."""
    if os.getenv("BIM_STAGING_ENV") != "staging":
        raise RuntimeError(
            "Fail-closed: set BIM_STAGING_ENV=staging to opt into real Supabase smoke."
        )

    url = (os.getenv("SUPABASE_URL") or "").strip()
    key = (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    owner_id = (os.getenv("SMOKE_OWNER_ID") or "").strip()
    allowed_ref = (os.getenv("SMOKE_ALLOWED_PROJECT_REF") or "").strip()
    prod_ref = (os.getenv("BIM_PROD_PROJECT_REF") or "").strip()
    bucket = (os.getenv("SUPABASE_STORAGE_BUCKET") or "drawings").strip()

    missing = [
        name
        for name, val in (
            ("SUPABASE_URL", url),
            ("SUPABASE_SERVICE_ROLE_KEY", key),
            ("SMOKE_OWNER_ID", owner_id),
            ("SMOKE_ALLOWED_PROJECT_REF", allowed_ref),
        )
        if not val
    ]
    if missing:
        raise RuntimeError(
            f"Fail-closed: RUN_SUPABASE_SMOKE=1 requires {', '.join(missing)}."
        )

    try:
        uuid.UUID(owner_id)
    except ValueError as exc:
        raise RuntimeError("Fail-closed: SMOKE_OWNER_ID must be a valid UUID.") from exc

    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in {"http", "https"} or not host:
        raise RuntimeError("Fail-closed: SUPABASE_URL must be a valid http(s) URL.")

    if prod_ref and (
        host == prod_ref.lower() or host.startswith(f"{prod_ref.lower()}.")
    ):
        raise RuntimeError(
            "Fail-closed: SUPABASE_URL matches BIM_PROD_PROJECT_REF (prod blocked)."
        )

    allowed_lower = allowed_ref.lower()
    is_local = allowed_lower in {"localhost", "127.0.0.1"} and host == allowed_lower
    is_ref_host = host == f"{allowed_lower}.supabase.co"
    if not (is_local or is_ref_host):
        raise RuntimeError(
            "Fail-closed: SUPABASE_URL host does not match SMOKE_ALLOWED_PROJECT_REF."
        )

    return url, key, owner_id, bucket


@unittest.skipUnless(
    _SMOKE_REQUESTED,
    "staging smoke: opt in with RUN_SUPABASE_SMOKE=1 + BIM_STAGING_ENV=staging",
)
class TestBIM300RealStorageSmoke(unittest.TestCase):
    def setUp(self) -> None:
        from fastapi.testclient import TestClient
        from supabase import create_client

        from src.core.auth import CurrentUser, get_current_user
        from src.core.config import get_settings
        from src.infrastructure.supabase import get_supabase_client
        from src.main import app

        self.url, key, self.owner_id, self.bucket = _validate_isolated_staging_env()
        settings = get_settings()
        self.assertEqual(
            settings.SUPABASE_URL.rstrip("/"),
            self.url.rstrip("/"),
            "app settings.SUPABASE_URL must match smoke SUPABASE_URL",
        )
        self.assertEqual(
            settings.SUPABASE_STORAGE_BUCKET,
            self.bucket,
            "app settings.SUPABASE_STORAGE_BUCKET must match smoke bucket",
        )

        self.run_id = uuid.uuid4().hex[:12]
        self.prefix = f"bim300-smoke-{self.run_id}-"
        self.service = create_client(self.url, key)
        self.cleanup_paths: list[str] = []
        self.cleanup_ids: list[str] = []

        app.dependency_overrides.clear()
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id=self.owner_id,
            email=f"smoke-{self.run_id}@synthetic.invalid",
            role="engineer",
        )
        app.dependency_overrides[get_supabase_client] = lambda: self.service
        self.app = app
        self.client = TestClient(app)

        host = urlsplit(self.url).hostname or "unknown"
        print(
            f"[BIM-300 smoke] sha={_git_sha()} target={host} "
            f"bucket={self.bucket} run={self.run_id}"
        )

    def tearDown(self) -> None:
        self.app.dependency_overrides.clear()
        # Clean up any drawings created under this run's synthetic prefix, even if
        # create failed partway through and never returned HTTP 200.
        try:
            rows = (
                self.service.table("drawings")
                .select("id,storage_path")
                .eq("owner_id", self.owner_id)
                .like("original_file_name", f"{self.prefix}%")
                .execute()
                .data
            )
            if isinstance(rows, list):
                for row in rows:
                    if isinstance(row, dict):
                        if row.get("id"):
                            self.cleanup_ids.append(str(row["id"]))
                        if row.get("storage_path"):
                            self.cleanup_paths.append(str(row["storage_path"]))
        except Exception:
            pass

        unique_paths = list(dict.fromkeys(self.cleanup_paths))
        if unique_paths:
            try:
                self.service.storage.from_(self.bucket).remove(unique_paths)
            except Exception:
                pass
        for drawing_id in dict.fromkeys(self.cleanup_ids):
            try:
                self.service.table("drawings").delete().eq("id", drawing_id).execute()
            except Exception:
                pass

    def test_real_storage_immutability_process_rollout_and_legacy_missing(
        self,
    ) -> None:
        import httpx

        dxf_a = (FIXTURES_DIR / "01_simple_rooms_mm.dxf").read_bytes()
        dxf_b = (FIXTURES_DIR / "02_cafe_office_plan_mm.dxf").read_bytes()
        hash_a = hashlib.sha256(dxf_a).hexdigest()
        hash_b = hashlib.sha256(dxf_b).hexdigest()
        self.assertNotEqual(hash_a, hash_b)

        # 1. Immutability across two distinct synthetic DXF files + /process
        attempt_id = str(uuid.uuid4())
        fname_a = f"{self.prefix}immut.dxf"
        r1 = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": fname_a,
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

        # Refresh signed URL while pending (same drawing ID & path)
        r_ref = self.client.post(f"/api/v1/drawings/{drawing_id}/upload-url")
        self.assertEqual(r_ref.status_code, 200)
        self.assertEqual(r_ref.json()["drawing"]["id"], drawing_id)
        self.assertEqual(r_ref.json()["upload"]["path"], storage_path)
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

        # Process DXF A and capture extracted rooms
        proc_a = self.client.post(f"/api/v1/drawings/{drawing_id}/process")
        self.assertEqual(proc_a.status_code, 200)
        detail_before = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(detail_before.status_code, 200)
        room_ids_before = sorted(r["id"] for r in detail_before.json()["rooms"])
        self.assertGreater(len(room_ids_before), 0)

        # Replay POST /drawings with same client_upload_id -> same ID, upload=None
        replay = self.client.post(
            "/api/v1/drawings",
            json={
                "original_file_name": fname_a,
                "units": "mm",
                "client_upload_id": attempt_id,
            },
        )
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json()["drawing"]["id"], drawing_id)
        self.assertIsNone(replay.json()["upload"])

        # Stale earlier signed URL CANNOT overwrite DXF A with DXF B
        put_b = httpx.put(
            first_url,
            content=dxf_b,
            headers={"content-type": "application/dxf"},
            timeout=60,
        )
        self.assertGreaterEqual(put_b.status_code, 400)
        stored = self.service.storage.from_(self.bucket).download(storage_path)
        self.assertEqual(hashlib.sha256(stored).hexdigest(), hash_a)

        detail_after = self.client.get(f"/api/v1/drawings/{drawing_id}")
        self.assertEqual(detail_after.status_code, 200)
        room_ids_after = sorted(r["id"] for r in detail_after.json()["rooms"])
        self.assertEqual(room_ids_after, room_ids_before)

        # 2. Old Web + New API rollout (no client_upload_id, no /complete-upload)
        legacy = self.client.post(
            "/api/v1/drawings",
            json={"original_file_name": f"{self.prefix}legacy.dxf", "units": "mm"},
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

        proc_legacy = self.client.post(f"/api/v1/drawings/{legacy_id}/process")
        self.assertEqual(proc_legacy.status_code, 200)

        # 3. Legacy uploaded row with missing Storage object -> demotes to pending
        orphan_path = f"{self.owner_id}/{uuid.uuid4()}/{self.prefix}orphan.dxf"
        inserted = (
            self.service.table("drawings")
            .insert(
                {
                    "owner_id": self.owner_id,
                    "original_file_name": f"{self.prefix}orphan.dxf",
                    "storage_path": orphan_path,
                    "units": "mm",
                    "status": "uploaded",
                }
            )
            .execute()
        )
        orphan_id = str(inserted.data[0]["id"])
        self.cleanup_ids.append(orphan_id)

        orphan_detail = self.client.get(f"/api/v1/drawings/{orphan_id}")
        self.assertEqual(orphan_detail.status_code, 200)
        self.assertEqual(orphan_detail.json()["status"], "pending")
        self.assertIsNone(orphan_detail.json()["source_download_url"])

        orphan_proc = self.client.post(f"/api/v1/drawings/{orphan_id}/process")
        self.assertEqual(orphan_proc.status_code, 409)


if __name__ == "__main__":
    unittest.main()
