"""BIM-298: тести імпорту каталогу правил із CSV.

Два рівні:
  1. Еквівалентність даних: реальний supabase/data/rules.csv через реальний
     парсер дає ті самі правила, що раніше сиділи в міграціях (кількість, ключові
     значення й статуси — ті, що перевіряв assertions.sql).
  2. API POST /api/v1/rules/import: лише адміністратор; валідні рядки upsert-яться;
     некоректні повертаються як помилки по рядках і НЕ імпортуються.
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

API_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = API_DIR.parent.parent
RULES_CSV = REPO_ROOT / "supabase" / "data" / "rules.csv"
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from src.core.auth import CurrentUser, get_current_user  # noqa: E402
from src.infrastructure.supabase import get_supabase_client  # noqa: E402
from src.main import app  # noqa: E402
from src.modules.rules.import_service import parse_rules_csv  # noqa: E402
from src.modules.rules.load_catalog import build_sql  # noqa: E402
from tests.fakes import FakeTable, fake_supabase  # noqa: E402

HEADER = (
    "rule_id,name,device_type,document,clause,conditions,value,value_kind,"
    "room_types,min_height_m,max_height_m,source_url,status,verification_status"
)

EXPECTED_RULE_IDS = {
    "SMOKE_GRID_HEIGHT_3_5",
    "SMOKE_WALL_CLEARANCE",
    "SOUNDER_GENERAL_LEVEL",
    "SOUNDER_SLEEPING_ROOM_LEVEL",
    "SMOKE_GRID_HEIGHT_3_5_6",
    "SMOKE_GRID_HEIGHT_6_10",
    "SMOKE_GRID_HEIGHT_10_12",
    "SMOKE_WALL_HEIGHT_3_5_6",
    "SMOKE_WALL_HEIGHT_6_10",
    "SMOKE_WALL_HEIGHT_10_12",
    "HEAT_GRID_HEIGHT_3_5",
    "HEAT_GRID_HEIGHT_3_5_6",
    "HEAT_GRID_HEIGHT_6_9",
    "HEAT_WALL_HEIGHT_3_5",
    "HEAT_WALL_HEIGHT_3_5_6",
    "HEAT_WALL_HEIGHT_6_9",
    "MANUAL_CALL_POINT_SPACING_DSTU",
    "MANUAL_CALL_POINT_SPACING_DBN",
    "SOUNDER_PLACEMENT_GENERAL",
    "SOUNDER_PLACEMENT_SLEEPING_ROOM",
    "KITCHEN_HEAT_GRID_H_3_5",
    "KITCHEN_HEAT_WALL_H_3_5",
    "KITCHEN_HEAT_GRID_H_3_5_6",
    "KITCHEN_HEAT_WALL_H_3_5_6",
}


class TestRulesCsvEquivalence(unittest.TestCase):
    """Файл даних відтворює те, що раніше було в міграціях."""

    def setUp(self) -> None:
        self.result = parse_rules_csv(RULES_CSV.read_text(encoding="utf-8"))
        self.by_id = {r["rule_id"]: r for r in self.result.rows}

    def test_parses_all_rules_without_errors(self) -> None:
        self.assertEqual(self.result.errors, [])
        self.assertEqual(len(self.result.rows), 24)
        self.assertEqual(set(self.by_id), EXPECTED_RULE_IDS)

    def test_height_rules_invariants(self) -> None:
        # Ті самі інваріанти, що перевіряв assertions.sql (BIM-73).
        heights = {
            "SMOKE_GRID_HEIGHT_3_5_6",
            "SMOKE_GRID_HEIGHT_6_10",
            "SMOKE_GRID_HEIGHT_10_12",
            "SMOKE_WALL_HEIGHT_3_5_6",
            "SMOKE_WALL_HEIGHT_6_10",
            "SMOKE_WALL_HEIGHT_10_12",
            "HEAT_GRID_HEIGHT_3_5",
            "HEAT_GRID_HEIGHT_3_5_6",
            "HEAT_GRID_HEIGHT_6_9",
            "HEAT_WALL_HEIGHT_3_5",
            "HEAT_WALL_HEIGHT_3_5_6",
            "HEAT_WALL_HEIGHT_6_9",
        }
        self.assertTrue(heights.issubset(set(self.by_id)))
        for rid in ("HEAT_GRID_HEIGHT_6_9", "HEAT_WALL_HEIGHT_6_9"):
            self.assertEqual(self.by_id[rid]["verification_status"], "needs_review")

    def test_manual_call_point_values(self) -> None:
        self.assertEqual(self.by_id["MANUAL_CALL_POINT_SPACING_DSTU"]["value"], 30)
        self.assertEqual(self.by_id["MANUAL_CALL_POINT_SPACING_DBN"]["value"], 50)
        for rid in ("MANUAL_CALL_POINT_SPACING_DSTU", "MANUAL_CALL_POINT_SPACING_DBN"):
            self.assertEqual(self.by_id[rid]["device_type"], "manual_call_point")
            self.assertEqual(self.by_id[rid]["verification_status"], "verified")

    def test_sounder_placement_rules(self) -> None:
        for rid in ("SOUNDER_PLACEMENT_GENERAL", "SOUNDER_PLACEMENT_SLEEPING_ROOM"):
            self.assertEqual(self.by_id[rid]["device_type"], "sounder")
            self.assertEqual(self.by_id[rid]["value_kind"], "max_grid_spacing_m")
            self.assertEqual(self.by_id[rid]["verification_status"], "needs_review")
        self.assertIn(
            "sleeping_room", self.by_id["SOUNDER_PLACEMENT_SLEEPING_ROOM"]["room_types"]
        )

    def test_threshold_mirrors_value(self) -> None:
        for row in self.result.rows:
            self.assertEqual(row["threshold"], row["value"])


class TestRulesImportValidation(unittest.TestCase):
    """Валідатор повертає помилки по рядках, не ламаючись на всьому файлі."""

    HEADER = (
        "rule_id,name,device_type,document,clause,conditions,value,value_kind,"
        "room_types,min_height_m,max_height_m,source_url,status,verification_status"
    )

    def _csv(self, *rows: str) -> str:
        return "\n".join([self.HEADER, *rows]) + "\n"

    def test_missing_column_fails_whole_file(self) -> None:
        bad = "rule_id,name\nR1,n\n"
        result = parse_rules_csv(bad)
        self.assertFalse(result.ok)
        self.assertEqual(result.rows, [])

    def test_bad_rows_reported_valid_kept(self) -> None:
        csv_text = self._csv(
            # валідний
            "OK_RULE,Назва,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,3.5,"
            "https://x,verified,verified",
            # device_type поза переліком
            "BAD_DEV,Назва,laser,ДБН,6.5,{},9,max_grid_spacing_m,,,,https://x,"
            "needs_review,needs_review",
            # value <= 0
            "BAD_VAL,Назва,smoke_detector,ДБН,6.5,{},0,max_grid_spacing_m,,,,"
            "https://x,needs_review,needs_review",
            # verified без clause/source_url
            "BAD_VERIFIED,Назва,smoke_detector,,,{},9,max_grid_spacing_m,,,,,"
            "verified,verified",
            # невалідний JSON у conditions
            "BAD_JSON,Назва,smoke_detector,ДБН,6.5,{nope},9,max_grid_spacing_m,,,,"
            "https://x,needs_review,needs_review",
        )
        result = parse_rules_csv(csv_text)
        ok_ids = {r["rule_id"] for r in result.rows}
        self.assertEqual(ok_ids, {"OK_RULE"})
        bad_ids = {e.rule_id for e in result.errors}
        self.assertEqual(bad_ids, {"BAD_DEV", "BAD_VAL", "BAD_VERIFIED", "BAD_JSON"})
        self.assertEqual(result.total, 5)

    def test_duplicate_rule_id_in_file(self) -> None:
        csv_text = self._csv(
            "DUP,Назва,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,,https://x,"
            "verified,verified",
            "DUP,Назва2,smoke_detector,ДБН,6.5,{},8,max_grid_spacing_m,,,,https://x,"
            "verified,verified",
        )
        result = parse_rules_csv(csv_text)
        self.assertEqual(len(result.rows), 1)
        self.assertEqual(len(result.errors), 1)
        self.assertIn("дубльований", " ".join(result.errors[0].messages))


class TestRulesImportEndpoint(unittest.TestCase):
    """POST /api/v1/rules/import — доступ і поведінка."""

    def setUp(self) -> None:
        self.rules_table = FakeTable([])
        self.supabase = fake_supabase({"rules": self.rules_table})
        app.dependency_overrides[get_supabase_client] = lambda: self.supabase
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()

    def _as(self, role: str) -> None:
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id="u-1", email="u@example.com", role=role
        )

    def _post(self, csv_text: str):
        return self.client.post(
            "/api/v1/rules/import",
            content=csv_text.encode("utf-8"),
            headers={"content-type": "text/csv"},
        )

    def test_engineer_forbidden(self) -> None:
        self._as("engineer")
        resp = self._post("rule_id\n")
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(self.rules_table.inserts, [])

    def test_admin_imports_full_catalog(self) -> None:
        self._as("admin")
        resp = self._post(RULES_CSV.read_text(encoding="utf-8"))
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["total"], 24)
        self.assertEqual(body["imported"], 24)
        self.assertEqual(body["failed"], 0)
        self.assertEqual(body["errors"], [])
        # upsert отримав усі 24 рядки, без легасі-колонки
        self.assertEqual(len(self.rules_table.inserts), 24)
        self.assertNotIn("id", self.rules_table.inserts[0])

    def test_admin_bad_rows_return_per_row_errors(self) -> None:
        self._as("admin")
        header = (
            "rule_id,name,device_type,document,clause,conditions,value,value_kind,"
            "room_types,min_height_m,max_height_m,source_url,status,verification_status"
        )
        csv_text = (
            header
            + "\nGOOD,Назва,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,3.5,"
            "https://x,verified,verified"
            + "\nBADV,Назва,smoke_detector,ДБН,6.5,{},-1,max_grid_spacing_m,,,,"
            "https://x,needs_review,needs_review\n"
        )
        resp = self._post(csv_text)
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["imported"], 1)
        self.assertEqual(body["failed"], 1)
        self.assertEqual(body["errors"][0]["rule_id"], "BADV")
        # лише валідний рядок дійшов до upsert
        self.assertEqual(len(self.rules_table.inserts), 1)
        self.assertEqual(self.rules_table.inserts[0]["rule_id"], "GOOD")


def _csv(*rows: str) -> str:
    return "\n".join([HEADER, *rows]) + "\n"


class TestNonFiniteRejected(unittest.TestCase):
    """P2a: NaN/Infinity не обходять валідацію й не доходять до upsert."""

    def test_non_finite_numbers_and_conditions_rejected(self) -> None:
        csv_text = _csv(
            # валідний опорний рядок
            "OKR,Назва,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,3.5,"
            "https://x,verified,verified",
            # value = NaN (float('nan') проходив би value > 0)
            "VN,Назва,smoke_detector,ДБН,6.5,{},NaN,max_grid_spacing_m,,,,"
            "https://x,needs_review,needs_review",
            # value = Infinity
            "VI,Назва,smoke_detector,ДБН,6.5,{},Infinity,max_grid_spacing_m,,,,"
            "https://x,needs_review,needs_review",
            # min_height = NaN (min > max з NaN давав би False)
            "HN,Назва,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,NaN,3.5,"
            "https://x,needs_review,needs_review",
            # NaN всередині conditions (json.loads приймає за замовчуванням)
            'CN,Назва,smoke_detector,ДБН,6.5,{"a": NaN},9,max_grid_spacing_m,,,,'
            "https://x,needs_review,needs_review",
            # Infinity у вкладеному об'єкті conditions
            'CI,Назва,smoke_detector,ДБН,6.5,{"a": {"b": Infinity}},9,'
            "max_grid_spacing_m,,,,https://x,needs_review,needs_review",
        )
        result = parse_rules_csv(csv_text)
        ok_ids = {r["rule_id"] for r in result.rows}
        bad_ids = {e.rule_id for e in result.errors}
        self.assertEqual(ok_ids, {"OKR"})
        self.assertEqual(bad_ids, {"VN", "VI", "HN", "CN", "CI"})
        # жодне не-скінченне значення не доходить до payload-ів
        for row in result.rows:
            self.assertTrue(row["value"] == row["value"])  # not NaN


class TestFacpAccepted(unittest.TestCase):
    """P2b: facp дозволений чинним CHECK -> парсер має його приймати."""

    def test_facp_device_type_accepted(self) -> None:
        csv_text = _csv(
            "FACP_RULE,ПКП,facp,ДБН,7.1,{},1,,,,,https://x,needs_review,needs_review"
        )
        result = parse_rules_csv(csv_text)
        self.assertEqual(result.errors, [])
        self.assertEqual(result.rows[0]["device_type"], "facp")


class TestApiAndBootstrapAgree(unittest.TestCase):
    """P2b: обидва імпортери (API та bootstrap) приймають ОДНЕ й те саме.

    Обидва шляхи використовують parse_rules_csv, тож на однакових CSV (включно з
    facp, пробілами в room_types, невалідними conditions і NaN) вони дають той
    самий набір прийнятих рядків і ті самі значення полів.
    """

    EDGE_CSV = _csv(
        # facp + пробіли в room_types
        "E_FACP,ПКП,facp,ДБН,7.1,{},1,, kitchen ; sleeping_room ,,,"
        "https://x,needs_review,needs_review",
        # валідний димовий
        "E_SMOKE,Дим,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,3.5,"
        "https://x,verified,verified",
        # невалідний conditions -> відхиляється обома
        "E_BADJSON,Погане,smoke_detector,ДБН,6.5,{oops},9,max_grid_spacing_m,,,,"
        "https://x,needs_review,needs_review",
        # NaN у value -> відхиляється обома
        "E_NAN,НаН,smoke_detector,ДБН,6.5,{},NaN,max_grid_spacing_m,,,,"
        "https://x,needs_review,needs_review",
    )

    def setUp(self) -> None:
        self.rules_table = FakeTable([])
        self.supabase = fake_supabase({"rules": self.rules_table})
        app.dependency_overrides[get_supabase_client] = lambda: self.supabase
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id="u-1", email="a@example.com", role="admin"
        )
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()

    def test_same_accepted_rows_and_values(self) -> None:
        parsed = parse_rules_csv(self.EDGE_CSV)
        accepted = {r["rule_id"] for r in parsed.rows}
        rejected = {e.rule_id for e in parsed.errors}
        self.assertEqual(accepted, {"E_FACP", "E_SMOKE"})
        self.assertEqual(rejected, {"E_BADJSON", "E_NAN"})
        # пробіли в room_types нормалізовано однаково
        facp = next(r for r in parsed.rows if r["rule_id"] == "E_FACP")
        self.assertEqual(facp["room_types"], ["kitchen", "sleeping_room"])

        # Шлях API: upsert отримує рівно parse_rules_csv(.).rows
        resp = self.client.post(
            "/api/v1/rules/import",
            content=self.EDGE_CSV.encode("utf-8"),
            headers={"content-type": "text/csv"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(self.rules_table.inserts, parsed.rows)
        self.assertEqual({e["rule_id"] for e in resp.json()["errors"]}, rejected)

        # Шлях bootstrap: SQL будується з тих самих рядків і покриває ті самі rule_id
        sql = build_sql(parsed.rows)
        for rid in accepted:
            self.assertIn(f"'{rid}'", sql)
        for rid in rejected:
            self.assertNotIn(f"'{rid}'", sql)


class TestRulesStatusConflictRegression(unittest.TestCase):
    """P1: конфлікт status і verification_status відхиляється (канон — другий)."""

    def setUp(self) -> None:
        self.rules_table = FakeTable([])
        self.supabase = fake_supabase({"rules": self.rules_table})
        app.dependency_overrides[get_supabase_client] = lambda: self.supabase
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id="u-admin", email="admin@example.com", role="admin"
        )
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()

    def test_conflicting_status_directions_rejected_and_valid_kept(self) -> None:
        csv_text = _csv(
            # Конфлікт 1: status=verified, verification_status=needs_review без джерела
            "CONFLICT_V_NR,Назва,smoke_detector,ДБН,,{},9,max_grid_spacing_m,,,3.5,,"
            "verified,needs_review",
            # Конфлікт 2: status=needs_review, verification_status=verified з джерелом
            "CONFLICT_NR_V,Назва,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,3.5,"
            "https://uas.gov.ua/,needs_review,verified",
            # Валідний needs_review (порожній status наслідує verification_status)
            "OK_NR_EMPTY,Попереднє,smoke_detector,ДБН,,{},8,max_grid_spacing_m,,,3.5,,"
            ",needs_review",
            # Валідний verified із джерелом і пунктом
            "OK_VERIFIED,Перевірене,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,3.5,"
            "https://uas.gov.ua/,verified,verified",
        )
        resp = self.client.post(
            "/api/v1/rules/import",
            content=csv_text.encode("utf-8"),
            headers={"content-type": "text/csv"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["total"], 4)
        self.assertEqual(body["imported"], 2)
        self.assertEqual(body["failed"], 2)
        self.assertEqual(
            {e["rule_id"] for e in body["errors"]},
            {"CONFLICT_V_NR", "CONFLICT_NR_V"},
        )
        self.assertEqual(
            {row["rule_id"] for row in self.rules_table.inserts},
            {"OK_NR_EMPTY", "OK_VERIFIED"},
        )
        nr_row = next(
            r for r in self.rules_table.inserts if r["rule_id"] == "OK_NR_EMPTY"
        )
        self.assertEqual(nr_row["status"], "needs_review")
        self.assertEqual(nr_row["verification_status"], "needs_review")

    def test_get_rules_prefers_canonical_verification_status_over_status(self) -> None:
        self.rules_table.rows = [
            {
                "id": "uuid-legacy-conflict",
                "rule_id": "LEGACY_CONFLICT",
                "name": "Конфліктне правило в БД",
                "device_type": "smoke_detector",
                "document": "ДБН",
                "clause": None,
                "source_url": None,
                "value": 9,
                "threshold": 9,
                "value_kind": "max_grid_spacing_m",
                "room_types": [],
                "status": "verified",
                "verification_status": "needs_review",
            }
        ]
        resp = self.client.get("/api/v1/rules")
        self.assertEqual(resp.status_code, 200, resp.text)
        item = resp.json()["items"][0]
        self.assertEqual(item["status"], "needs_verification")


class TestRulesUtf8StrictRegression(unittest.TestCase):
    """P1: невалідний UTF-8 відхиляється без upsert; BOM + кирилиця зберігаються."""

    def setUp(self) -> None:
        self.rules_table = FakeTable([])
        self.supabase = fake_supabase({"rules": self.rules_table})
        app.dependency_overrides[get_supabase_client] = lambda: self.supabase
        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id="u-admin", email="admin@example.com", role="admin"
        )
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()

    def test_invalid_utf8_byte_in_name_rejected_without_upsert(self) -> None:
        raw = (
            HEADER
            + "\nBAD_NAME,__BYTE__,smoke_detector,ДБН,6.5,{},9,"
            "max_grid_spacing_m,,,3.5,https://uas.gov.ua/,verified,verified\n"
        ).encode("utf-8").replace(b"__BYTE__", b"bad\xffname")
        resp = self.client.post(
            "/api/v1/rules/import",
            content=raw,
            headers={"content-type": "text/csv"},
        )
        self.assertIn(resp.status_code, (400, 422), resp.text)
        self.assertEqual(self.rules_table.inserts, [])

    def test_invalid_utf8_byte_in_rule_id_rejected_without_upsert(self) -> None:
        raw = (
            HEADER
            + "\n__ID__,Назва,smoke_detector,ДБН,6.5,{},9,max_grid_spacing_m,,,3.5,"
            "https://uas.gov.ua/,verified,verified\n"
        ).encode("utf-8").replace(b"__ID__", b"RULE_\xff_1")
        resp = self.client.post(
            "/api/v1/rules/import",
            content=raw,
            headers={"content-type": "text/csv"},
        )
        self.assertIn(resp.status_code, (400, 422), resp.text)
        self.assertEqual(self.rules_table.inserts, [])

    def test_utf8_bom_and_cyrillic_preserved_exactly(self) -> None:
        csv_text = _csv(
            "CYR_RULE,Крок сітки для димових сповіщувачів,smoke_detector,"
            "ДБН В.2.5-56:2014,п. 6.5,{},9,max_grid_spacing_m,,,3.5,"
            "https://uas.gov.ua/,verified,verified"
        )
        raw = b"\xef\xbb\xbf" + csv_text.encode("utf-8")
        resp = self.client.post(
            "/api/v1/rules/import",
            content=raw,
            headers={"content-type": "text/csv"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["imported"], 1)
        self.assertEqual(body["failed"], 0)
        self.assertEqual(self.rules_table.inserts[0]["rule_id"], "CYR_RULE")
        self.assertEqual(
            self.rules_table.inserts[0]["name"],
            "Крок сітки для димових сповіщувачів",
        )


class TestRulesRowNumberingRegression(unittest.TestCase):
    """P2: 1-based індекс запису даних (без заголовка) і окрема помилка заголовка."""

    def test_multiline_quoted_record_keeps_data_record_index(self) -> None:
        csv_text = _csv(
            'BAD_FIRST,"Перший\nбагаторядковий запис",smoke_detector,ДБН,6.5,{},-5,'
            "max_grid_spacing_m,,,3.5,https://uas.gov.ua/,verified,verified",
            'BAD_SECOND,"Другий запис",laser,ДБН,6.5,{},9,'
            "max_grid_spacing_m,,,3.5,https://uas.gov.ua/,verified,verified",
        )
        result = parse_rules_csv(csv_text)
        self.assertEqual(result.rows, [])
        self.assertEqual([(e.row, e.rule_id) for e in result.errors], [
            (1, "BAD_FIRST"),
            (2, "BAD_SECOND"),
        ])

    def test_missing_column_returns_zero_imported_and_single_header_error(self) -> None:
        bad_header = (
            "rule_id,name,device_type,document,conditions,value,value_kind,"
            "room_types,min_height_m,max_height_m,source_url,status,verification_status"
        )
        csv_text = (
            bad_header
            + "\nR1,Назва,smoke_detector,ДБН,{},9,max_grid_spacing_m,,,3.5,"
            "https://uas.gov.ua/,verified,verified\n"
        )
        result = parse_rules_csv(csv_text)
        self.assertEqual(result.rows, [])
        self.assertEqual(result.total, 1)
        self.assertEqual(len(result.errors), 1)
        self.assertEqual(result.errors[0].row, 0)
        self.assertIsNone(result.errors[0].rule_id)
        self.assertEqual(result.errors[0].messages, ["Відсутні колонки: clause"])


if __name__ == "__main__":
    unittest.main()
