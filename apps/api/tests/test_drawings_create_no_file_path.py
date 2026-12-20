"""BIM-297 регрес: create_drawing більше НЕ пише легасі-колонку file_path.

Колонку drawings.file_path видаляє міграція 022 (після викатки цього коду). Якщо
ендпойнт знову почне класти file_path в insert, після дропу колонки створення
креслення зламається. Тест фіксує контракт payload і проганяє реальний код
ендпойнта (через TestClient), мокаючи лише межу Supabase (БД + сторідж), а не логіку.
"""

import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

os.environ.setdefault("SUPABASE_URL", "https://mock.supabase.co")
os.environ.setdefault("SUPABASE_SERVICE_ROLE_KEY", "mock-service-role-key")

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from src.core.auth import CurrentUser, get_current_user  # noqa: E402
from src.main import app  # noqa: E402


class _FakeDrawingsTable:
    """Фіксує insert-payload і повертає рядок так, як це робить БД (id/created_at)."""

    def __init__(self) -> None:
        self.inserts: list[dict] = []
        self._payload: dict | None = None

    def insert(self, payload: dict) -> "_FakeDrawingsTable":
        self._payload = payload
        self.inserts.append(payload)
        return self

    def execute(self) -> SimpleNamespace:
        row = dict(self._payload or {})
        # Значення, які в реальній схемі дають DEFAULT-и (id, created_at).
        row.setdefault("id", str(uuid4()))
        row.setdefault("created_at", "2026-01-01T00:00:00Z")
        return SimpleNamespace(data=[row])


class _FakeStorageBucket:
    def create_signed_upload_url(self, path: str) -> dict:
        return {"signedUrl": f"https://mock.supabase.co/upload/{path}"}


class _FakeStorage:
    def from_(self, _bucket: str) -> "_FakeStorageBucket":
        return _FakeStorageBucket()


class _FakeSupabase:
    def __init__(self) -> None:
        self.drawings = _FakeDrawingsTable()
        self.storage = _FakeStorage()

    def table(self, name: str) -> "_FakeDrawingsTable":
        assert name == "drawings", name
        return self.drawings


class TestCreateDrawingNoFilePath(unittest.TestCase):
    def setUp(self) -> None:
        self.fake = _FakeSupabase()
        self._patcher = patch(
            "src.infrastructure.supabase._get_cached_client",
            lambda *a, **k: self.fake,
        )
        self._patcher.start()
        app.dependency_overrides.clear()
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id="11111111-1111-1111-1111-111111111111",
            email="u@example.com",
            role="engineer",
        )
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()
        self._patcher.stop()

    def test_create_drawing_payload_has_no_file_path(self) -> None:
        resp = self.client.post(
            "/api/v1/drawings",
            json={"original_file_name": "plan.dxf", "units": "mm"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)

        self.assertEqual(len(self.fake.drawings.inserts), 1)
        payload = self.fake.drawings.inserts[0]
        # Головне: легасі-колонка НЕ пишеться…
        self.assertNotIn("file_path", payload)
        # …а справжня колонка — пишеться.
        self.assertIn("storage_path", payload)

        # Відповідь містить signed URL і правильний storage_path.
        body = resp.json()
        self.assertEqual(body["upload"]["path"], payload["storage_path"])
        self.assertTrue(body["upload"]["url"])


if __name__ == "__main__":
    unittest.main()
