"""BIM-297 — staging smoke: РЕАЛЬНИЙ POST /drawings проти справжнього Supabase.

Закриває останнє застереження рев'ю: SQL/код-тести перевіряють контракт запису,
але НЕ HTTP-відповідь і реальний signed upload URL. Цей тест проганяє справжній
код ендпойнта `create_drawing` через TestClient проти РЕАЛЬНОГО Supabase-проєкту
(БД + Storage) — без моків межі Supabase — і перевіряє:
  * HTTP 200;
  * у відповіді є робочий signed upload URL (реальний PUT у Storage проходить);
  * у БД створено рядок із коректним storage_path (== upload.path).
Прибирає за собою (видаляє об'єкт у Storage і рядок у БД).

НЕ запускається в CI/пісочниці: skip, доки не задано РЕАЛЬНІ креди staging:
  RUN_SUPABASE_SMOKE=1
  SUPABASE_URL=https://<project>.supabase.co
  SUPABASE_SERVICE_ROLE_KEY=<service-role-key>
  SMOKE_OWNER_ID=<uuid наявного profiles.id на staging>
  (опц.) SUPABASE_STORAGE_BUCKET (типово 'drawings')

Запуск на staging:
  RUN_SUPABASE_SMOKE=1 SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
  SMOKE_OWNER_ID=... python -m unittest \
    apps.api.tests.test_smoke_create_drawing_staging
"""

import os
import sys
import unittest
import uuid
from pathlib import Path

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

_REQUIRED = ("SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "SMOKE_OWNER_ID")


def _enabled() -> bool:
    if os.getenv("RUN_SUPABASE_SMOKE") != "1":
        return False
    if not os.getenv("SUPABASE_URL", "").startswith("http"):
        return False
    return all(os.getenv(k) for k in _REQUIRED)


@unittest.skipUnless(
    _enabled(),
    "staging smoke: задайте RUN_SUPABASE_SMOKE=1 + реальні SUPABASE_URL/"
    "SUPABASE_SERVICE_ROLE_KEY/SMOKE_OWNER_ID (пропускається в CI/пісочниці)",
)
class TestCreateDrawingStagingSmoke(unittest.TestCase):
    def test_real_post_returns_working_signed_url_and_persists_storage_path(
        self,
    ) -> None:
        import httpx
        from fastapi.testclient import TestClient
        from supabase import create_client

        from src.core.auth import CurrentUser, get_current_user
        from src.main import app

        owner_id = os.environ["SMOKE_OWNER_ID"]
        bucket = os.getenv("SUPABASE_STORAGE_BUCKET", "drawings")
        service = create_client(
            os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"]
        )

        app.dependency_overrides.clear()
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id=owner_id, email="smoke@example.com", role="engineer"
        )
        client = TestClient(app)

        name = f"smoke-{uuid.uuid4()}.dxf"
        storage_path = None
        drawing_id = None
        try:
            resp = client.post(
                "/api/v1/drawings", json={"original_file_name": name, "units": "mm"}
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            body = resp.json()

            # HTTP-контракт: реальний signed URL + узгоджений storage_path
            url = body["upload"]["url"]
            self.assertTrue(url.startswith("http"), url)
            self.assertEqual(body["upload"]["path"], body["drawing"]["storage_path"])
            storage_path = body["drawing"]["storage_path"]
            drawing_id = body["drawing"]["id"]
            self.assertTrue(storage_path.startswith(owner_id), storage_path)

            # Реальний signed URL справді приймає завантаження у Storage.
            put = httpx.put(
                url,
                content=b"SMOKE",
                headers={"content-type": "application/octet-stream"},
                timeout=30,
            )
            self.assertLess(
                put.status_code, 400, f"PUT signed URL: {put.status_code} {put.text}"
            )

            # У БД створено рядок із тим самим storage_path.
            row = (
                service.table("drawings")
                .select("id,storage_path")
                .eq("id", drawing_id)
                .single()
                .execute()
            )
            self.assertEqual(row.data["storage_path"], storage_path)
        finally:
            app.dependency_overrides.clear()
            # Прибирання: об'єкт у Storage + рядок у БД.
            try:
                if storage_path:
                    service.storage.from_(bucket).remove([storage_path])
            except Exception:
                pass
            try:
                if drawing_id:
                    service.table("drawings").delete().eq("id", drawing_id).execute()
            except Exception:
                pass


if __name__ == "__main__":
    unittest.main()
