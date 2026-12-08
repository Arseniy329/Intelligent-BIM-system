"""BIM-283: система сама покриває сповіщувачами всю площу приміщення.

Перевіряємо, що ``place_devices_from_rule`` ставить стільки приладів і так, що
результат проходить перевірки покриття BIM-77 (findings.service):
  * повне покриття площі дисками радіуса ``step·√2/2``;
  * крок між сусідами (MST) ≤ норми кроку;
  * відстань від кожної стіни до найближчого приладу ≤ норми стіни;
  * площа на один прилад ≤ норми площі захисту,
— для прямокутних і неправильних контурів, а також коли вистачає 0,6 м
(приклад Олега: кімната 5 м).

Ці перевірки потребують справжнього shapely і виконуються в CI / локально.
"""

import math
import sys
import unittest
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from src.modules.placement.service import (  # noqa: E402
    RuleRecord,
    effective_grid_step_m,
    place_devices_from_rule,
)

# Значення з таблиці rules (звірка BIM-256), м.
SMOKE_3_5 = dict(threshold=9.0, max_protected_area_m2=80.0, wall=4.5)
SMOKE_3_5_6 = dict(threshold=8.5, max_protected_area_m2=70.0, wall=4.0)
HEAT_3_5 = dict(threshold=5.0, max_protected_area_m2=25.0, wall=2.5)


def _rule(params: dict) -> RuleRecord:
    return RuleRecord(
        id="rule-cov",
        threshold=params["threshold"],
        value_kind="max_grid_spacing_m",
        max_protected_area_m2=params["max_protected_area_m2"],
    )


def _coverage_radius(rule: RuleRecord) -> float:
    return effective_grid_step_m(rule) * math.sqrt(2.0) / 2.0


def _uncovered_area(
    poly: Polygon, pts: list[tuple[float, float]], r_cov: float
) -> float:
    covered = unary_union([Point(x, y).buffer(r_cov) for x, y in pts])
    diff = poly.difference(covered)
    return 0.0 if diff.is_empty else float(diff.area)


def _max_wall_distance(poly: Polygon, pts: list[tuple[float, float]]) -> float:
    coords = list(poly.exterior.coords)
    max_dist = 0.0
    for a, b in zip(coords, coords[1:], strict=False):
        if math.hypot(b[0] - a[0], b[1] - a[1]) < 0.1:
            continue
        seg = LineString([a, b])
        nearest = min(seg.distance(Point(x, y)) for x, y in pts)
        max_dist = max(max_dist, nearest)
    return max_dist


def _max_mst_edge(pts: list[tuple[float, float]]) -> float:
    m = len(pts)
    if m < 2:
        return 0.0
    in_tree = [False] * m
    in_tree[0] = True
    dist = [math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]) for i in range(m)]
    max_edge = 0.0
    for _ in range(m - 1):
        best, bd = -1, math.inf
        for i in range(m):
            if not in_tree[i] and dist[i] < bd:
                bd, best = dist[i], i
        in_tree[best] = True
        max_edge = max(max_edge, bd)
        for i in range(m):
            if not in_tree[i]:
                d = math.hypot(pts[i][0] - pts[best][0], pts[i][1] - pts[best][1])
                dist[i] = min(dist[i], d)
    return max_edge


class FullCoverageTestCase(unittest.TestCase):
    def assert_fully_covered(
        self,
        coords: list[tuple[float, float]],
        params: dict,
    ) -> list:
        rule = _rule(params)
        wall = params["wall"]
        devices = place_devices_from_rule(
            coords, rule, unit_scale_m=1.0, max_wall_distance_m=wall
        )
        self.assertGreaterEqual(len(devices), 1)
        poly = Polygon(coords)
        pts = [(d.x, d.y) for d in devices]

        # усі прилади всередині приміщення
        for x, y in pts:
            self.assertTrue(poly.covers(Point(x, y)))

        # повне покриття площі (той самий критерій, що й у BIM-77)
        r_cov = _coverage_radius(rule)
        tol = max(0.05, 0.005 * poly.area)
        self.assertLessEqual(
            _uncovered_area(poly, pts, r_cov),
            tol,
            msg="лишилась непокрита площа",
        )

        # крок між сусідами не більший за норму
        self.assertLessEqual(_max_mst_edge(pts), rule.threshold + 1e-4)

        # відстань до стіни не більша за норму
        self.assertLessEqual(_max_wall_distance(poly, pts), wall + 1e-4)

        # площа на один прилад не перевищує норму
        area_per = poly.area / len(pts)
        self.assertLessEqual(area_per, params["max_protected_area_m2"] + 1e-6)
        return devices

    def test_rectangle(self) -> None:
        self.assert_fully_covered([(0, 0), (10, 0), (10, 8), (0, 8)], SMOKE_3_5)

    def test_large_rectangle(self) -> None:
        self.assert_fully_covered([(0, 0), (20, 0), (20, 15), (0, 15)], SMOKE_3_5)

    def test_five_metre_room_oleg_example(self) -> None:
        # Приклад Олега: вузька кімната — повне покриття без попереджень.
        self.assert_fully_covered([(0, 0), (5, 0), (5, 8), (0, 8)], SMOKE_3_5)

    def test_l_shape(self) -> None:
        self.assert_fully_covered(
            [(0, 0), (12, 0), (12, 6), (6, 6), (6, 14), (0, 14)], SMOKE_3_5
        )

    def test_triangle(self) -> None:
        self.assert_fully_covered([(0, 0), (16, 0), (0, 12)], SMOKE_3_5)

    def test_beveled_corner(self) -> None:
        self.assert_fully_covered(
            [(0, 0), (14, 0), (18, 4), (18, 12), (0, 12)], SMOKE_3_5
        )

    def test_thin_room(self) -> None:
        self.assert_fully_covered([(0, 0), (3, 0), (3, 20), (0, 20)], SMOKE_3_5)

    def test_kitchen_heat(self) -> None:
        # Тепловий: менший радіус → потрібно більше приладів, але покриття повне.
        self.assert_fully_covered([(0, 0), (6, 0), (6, 5), (0, 5)], HEAT_3_5)

    def test_denser_rule_places_more_devices(self) -> None:
        # Те саме приміщення: тепловий (крок 5) густіший за димовий (крок 9).
        coords = [(0, 0), (12, 0), (12, 10), (0, 10)]
        smoke = place_devices_from_rule(
            coords,
            _rule(SMOKE_3_5),
            unit_scale_m=1.0,
            max_wall_distance_m=SMOKE_3_5["wall"],
        )
        heat = place_devices_from_rule(
            coords,
            _rule(HEAT_3_5),
            unit_scale_m=1.0,
            max_wall_distance_m=HEAT_3_5["wall"],
        )
        self.assertGreater(len(heat), len(smoke))

    def test_higher_room_uses_smaller_spacing(self) -> None:
        # Вища стеля (3,5–6 м) → менший крок, не менше приладів, ніж для низької.
        coords = [(0, 0), (18, 0), (18, 12), (0, 12)]
        low = place_devices_from_rule(
            coords,
            _rule(SMOKE_3_5),
            unit_scale_m=1.0,
            max_wall_distance_m=SMOKE_3_5["wall"],
        )
        high = place_devices_from_rule(
            coords,
            _rule(SMOKE_3_5_6),
            unit_scale_m=1.0,
            max_wall_distance_m=SMOKE_3_5_6["wall"],
        )
        self.assertGreaterEqual(len(high), len(low))


from uuid import uuid4  # noqa: E402

from src.modules.findings.service import evaluate_drawing_findings  # noqa: E402

# Категорії попереджень BIM-77 для сповіщувачів — за початком повідомлення.
_DETECTOR_WARNINGS = {
    "coverage": "Неповне покриття",
    "spacing": "Крок між сусідніми",
    "wall": "Відстань від стіни",
    "excess": "Надлишок приладів",
}


def _rule_row(rule_id, device_type, value_kind, value, *, max_area, max_height_m):
    conditions = {}
    if max_area is not None:
        conditions["max_protected_area_m2"] = max_area
    return {
        "id": str(uuid4()),
        "rule_id": rule_id,
        "name": rule_id,
        "device_type": device_type,
        "value_kind": value_kind,
        "room_types": [],
        "min_height_m": None,
        "max_height_m": max_height_m,
        "value": value,
        "conditions": conditions,
        "document": "ДСТУ EN 54-14:2021",
        "clause": "6.5.2",
        "source_url": "https://budstandart.ua/norm/dstu-en-54-14",
        "verification_status": "verified",
    }


def _smoke_rule_rows(params):
    return [
        _rule_row(
            "SMOKE_GRID",
            "smoke_detector",
            "max_grid_spacing_m",
            params["threshold"],
            max_area=params["max_protected_area_m2"],
            max_height_m=3.5,
        ),
        _rule_row(
            "SMOKE_WALL",
            "smoke_detector",
            "max_wall_distance_m",
            params["wall"],
            max_area=None,
            max_height_m=3.5,
        ),
    ]


def _room_rows(coords):
    return [
        {
            "id": "room-1",
            "name": "Приміщення",
            "type": "office",
            "height": 3.0,
            "area": Polygon(coords).area,
            "polygon": [{"x": x, "y": y} for x, y in coords],
        }
    ]


def _device_rows(points, drawing_id):
    return [
        {
            "id": str(uuid4()),
            "drawing_id": drawing_id,
            "room_id": "room-1",
            "type": "smoke_detector",
            "x": x,
            "y": y,
        }
        for x, y in points
    ]


class FindingsIntegrationTestCase(unittest.TestCase):
    """BIM-283: згенеровані прилади пропускаємо крізь СПРАВЖНІЙ оцінювач BIM-77.

    Перевіряємо, що повне покриття не підміняється новим попередженням — зокрема
    «Надлишок приладів», межу якого узгоджено з геометрією покриття (а не лише з
    площею). Формули перевірок НЕ переписуємо — викликаємо evaluate_drawing_findings.
    """

    def _run(self, coords, params, points):
        drawing_id = str(uuid4())
        findings = evaluate_drawing_findings(
            drawing_id=drawing_id,
            room_rows=_room_rows(coords),
            device_rows=_device_rows(points, drawing_id),
            rule_rows=_smoke_rule_rows(params),
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        hits = {k: [] for k in _DETECTOR_WARNINGS}
        for f in findings:
            msg = getattr(f, "message", "") or ""
            for key, prefix in _DETECTOR_WARNINGS.items():
                if prefix in msg:
                    hits[key].append(msg)
        return hits

    def _assert_clean(self, coords, params):
        devices = place_devices_from_rule(
            coords,
            _rule(params),
            unit_scale_m=1.0,
            max_wall_distance_m=params["wall"],
        )
        pts = [(d.x, d.y) for d in devices]
        hits = self._run(coords, params, pts)
        problems = {k: v[0] for k, v in hits.items() if v}
        self.assertEqual(
            problems, {}, msg=f"{len(pts)} приладів дали попередження: {problems}"
        )
        return len(pts)

    def test_large_rectangle_no_excess_warning(self) -> None:
        # 20×15 м, крок 9 м → сітка 3×2 = 6 приладів. Площева межа надлишку
        # (ceil(300/80)+1=5) хибно позначала б це як надлишок; геометрична межа
        # (3×2=6) — ні. Жодного попередження сповіщувачів.
        count = self._assert_clean([(0, 0), (20, 0), (20, 15), (0, 15)], SMOKE_3_5)
        self.assertGreaterEqual(count, 6)

    def test_rectangle_no_warnings(self) -> None:
        self._assert_clean([(0, 0), (10, 0), (10, 8), (0, 8)], SMOKE_3_5)

    def test_five_metre_room_no_warnings(self) -> None:
        self._assert_clean([(0, 0), (5, 0), (5, 8), (0, 8)], SMOKE_3_5)

    def test_l_shape_no_warnings(self) -> None:
        self._assert_clean(
            [(0, 0), (12, 0), (12, 6), (6, 6), (6, 14), (0, 14)], SMOKE_3_5
        )

    def test_triangle_no_warnings(self) -> None:
        self._assert_clean([(0, 0), (16, 0), (0, 12)], SMOKE_3_5)

    def test_beveled_no_warnings(self) -> None:
        self._assert_clean([(0, 0), (14, 0), (18, 4), (18, 12), (0, 12)], SMOKE_3_5)

    def test_genuine_redundancy_is_still_flagged(self) -> None:
        # Запобіжник: межу не вимкнено. Коректне покриття — без надлишку, а штучне
        # подвоєння приладів упритул ВСЕ ЩЕ дає попередження «Надлишок приладів».
        coords = [(0, 0), (20, 0), (20, 15), (0, 15)]
        base = place_devices_from_rule(
            coords,
            _rule(SMOKE_3_5),
            unit_scale_m=1.0,
            max_wall_distance_m=SMOKE_3_5["wall"],
        )
        self.assertEqual(
            self._run(coords, SMOKE_3_5, [(d.x, d.y) for d in base])["excess"], []
        )
        doubled = []
        for d in base:
            doubled.append((d.x, d.y))
            doubled.append((d.x + 0.3, d.y + 0.3))  # майже дублікат
        self.assertTrue(self._run(coords, SMOKE_3_5, doubled)["excess"])


if __name__ == "__main__":
    unittest.main()
