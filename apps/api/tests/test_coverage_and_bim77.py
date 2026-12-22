"""Comprehensive tests for BIM-77 + BIM-221 unified rules, LOS coverage, and
auto-placement matching Denys's BIM-258 building specifications.

NOTE: The 3 DXF fixture files from BIM-258
  - 01_L_building_same_area_36m2_h3m.dxf
  - 02_chamfer_protrusion_building_48m2_h32m.dxf
  - 03_irregular_building_and_5m_wide_room.dxf
are NOT present in this repository (`apps/api/tests/fixtures/`), so the
building-level tests below use clean synthetic polygons matching those exact
room dimensions and types.
"""

from __future__ import annotations

import math
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch
from uuid import uuid4

from shapely.geometry import Point, Polygon

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from src.contracts.generated import FindingSeverity  # noqa: E402
from src.modules.findings.service import evaluate_drawing_findings  # noqa: E402
from src.modules.placement.coverage import (  # noqa: E402
    DEFAULT_MIN_WALL_CLEARANCE_M,
    GeometryCheckError,
    ResolvedDetectorRule,
    evaluate_coverage,
    is_room_type_unset,
    normalize_room_type,
    place_detectors_for_coverage,
    visible_zone,
)
from src.modules.placement.service import (  # noqa: E402
    INSUFFICIENT_DATA,
    PLACED,
    REASON_ROOM_TYPE_UNKNOWN,
    build_placement_targets,
    build_resolved_detector_rule,
    place_detector_targets,
    resolve_detector_rule_for_room,
    select_rule_for_room,
    summarize_outcomes,
)


def _rule_row(
    *,
    rule_id: str,
    device_type: str = "smoke_detector",
    value_kind: str = "max_grid_spacing_m",
    value: float = 9.0,
    max_area: float | None = 80.0,
    min_clearance: float | None = None,
    room_types: list[str] | None = None,
    min_height_m: float | None = None,
    max_height_m: float | None = 3.5,
    document: str | None = "ДСТУ EN 54-14:2021",
    clause: str | None = "6.5.2, таблиця A.1",
    verification_status: str = "verified",
) -> dict[str, Any]:
    conditions: dict[str, Any] = {}
    if max_area is not None:
        conditions["max_protected_area_m2"] = max_area
    if min_clearance is not None:
        conditions["min_wall_clearance_m"] = min_clearance
    return {
        "id": str(uuid4()),
        "rule_id": rule_id,
        "name": rule_id,
        "device_type": device_type,
        "value_kind": value_kind,
        "room_types": list(room_types or []),
        "min_height_m": min_height_m,
        "max_height_m": max_height_m,
        "value": value,
        "threshold": value,
        "conditions": conditions,
        "document": document,
        "clause": clause,
        "source_url": "https://uas.gov.ua/national-fund-of-regulatory-documents/",
        "status": verification_status,
        "verification_status": verification_status,
    }


def _seed_catalog() -> list[dict[str, Any]]:
    """Mirror migrations 005 + 009 + 019 for point-type detectors."""
    return [
        _rule_row(
            rule_id="SMOKE_GRID_HEIGHT_3_5",
            device_type="smoke_detector",
            value_kind="max_grid_spacing_m",
            value=9.0,
            max_area=80.0,
            min_height_m=None,
            max_height_m=3.5,
            document="ДСТУ EN 54-14:2021",
            clause="6.5.2, таблиця A.1",
            verification_status="verified",
        ),
        _rule_row(
            rule_id="SMOKE_WALL_CLEARANCE",
            device_type="smoke_detector",
            value_kind="max_wall_distance_m",
            value=4.5,
            max_area=None,
            min_clearance=0.5,
            min_height_m=None,
            max_height_m=3.5,
            document="ДСТУ EN 54-14:2021",
            clause="6.5.2",
            verification_status="verified",
        ),
        _rule_row(
            rule_id="SMOKE_GRID_HEIGHT_3_5_6",
            device_type="smoke_detector",
            value_kind="max_grid_spacing_m",
            value=8.5,
            max_area=70.0,
            min_height_m=3.5,
            max_height_m=6.0,
            document="ДБН В.2.5-56:2014",
            clause="Додаток Б, таблиця Б.1",
            verification_status="verified",
        ),
        _rule_row(
            rule_id="SMOKE_WALL_HEIGHT_3_5_6",
            device_type="smoke_detector",
            value_kind="max_wall_distance_m",
            value=4.0,
            max_area=None,
            min_clearance=0.5,
            min_height_m=3.5,
            max_height_m=6.0,
            document="ДБН В.2.5-56:2014",
            clause="Додаток Б, таблиця Б.1",
            verification_status="verified",
        ),
        _rule_row(
            rule_id="KITCHEN_HEAT_GRID_H_3_5",
            device_type="heat_detector",
            value_kind="max_grid_spacing_m",
            value=5.0,
            max_area=25.0,
            room_types=["kitchen"],
            min_height_m=None,
            max_height_m=3.5,
            document="ДБН В.2.5-56:2014",
            clause="Додаток Б, таблиця Б.2, п. Б.1.4",
            verification_status="needs_review",
        ),
        _rule_row(
            rule_id="KITCHEN_HEAT_WALL_H_3_5",
            device_type="heat_detector",
            value_kind="max_wall_distance_m",
            value=2.5,
            max_area=None,
            min_clearance=0.5,
            room_types=["kitchen"],
            min_height_m=None,
            max_height_m=3.5,
            document="ДБН В.2.5-56:2014",
            clause="Додаток Б, таблиця Б.2",
            verification_status="needs_review",
        ),
        _rule_row(
            rule_id="KITCHEN_HEAT_GRID_H_3_5_6",
            device_type="heat_detector",
            value_kind="max_grid_spacing_m",
            value=4.5,
            max_area=20.0,
            room_types=["kitchen"],
            min_height_m=3.5,
            max_height_m=6.0,
            document="ДБН В.2.5-56:2014",
            clause="Додаток Б, таблиця Б.2, п. Б.1.4",
            verification_status="needs_review",
        ),
        _rule_row(
            rule_id="KITCHEN_HEAT_WALL_H_3_5_6",
            device_type="heat_detector",
            value_kind="max_wall_distance_m",
            value=2.0,
            max_area=None,
            min_clearance=0.5,
            room_types=["kitchen"],
            min_height_m=3.5,
            max_height_m=6.0,
            document="ДБН В.2.5-56:2014",
            clause="Додаток Б, таблиця Б.2",
            verification_status="needs_review",
        ),
        # Verified sounder rule so building tests isolate detector findings.
        _rule_row(
            rule_id="SOUNDER_PLACEMENT_TEST",
            device_type="sounder",
            value_kind="max_grid_spacing_m",
            value=25.0,
            max_area=None,
            min_height_m=None,
            max_height_m=None,
            document="ДСТУ EN 54-14:2021",
            clause="6.7.2",
            verification_status="verified",
        ),
    ]


def _resolved_from_catalog(
    catalog: list[dict[str, Any]],
    *,
    room_type: str,
    height_m: float,
) -> ResolvedDetectorRule:
    decision = resolve_detector_rule_for_room(
        catalog, room_type=room_type, height_m=height_m
    )
    assert decision.rule is not None
    wall_rule = select_rule_for_room(
        catalog,
        device_type=decision.rule.device_type,
        room_type=room_type,
        room_height_m=height_m,
        value_kind="max_wall_distance_m",
    )
    return build_resolved_detector_rule(
        catalog,
        grid_rule=decision.rule,
        wall_rule=wall_rule,
        room_type=room_type,
        height_m=height_m,
    )


def _room_row(
    room_id: str,
    name: str,
    room_type: str | None,
    height_m: float,
    coords: list[tuple[float, float]],
) -> dict[str, Any]:
    return {
        "id": room_id,
        "name": name,
        "type": room_type,
        "height": height_m,
        "area": Polygon(coords).area,
        "polygon": [{"x": x, "y": y} for x, y in coords],
        "confirmed": True,
    }


def _rect(
    w: float, h: float, x0: float = 0.0, y0: float = 0.0
) -> list[tuple[float, float]]:
    return [(x0, y0), (x0 + w, y0), (x0 + w, y0 + h), (x0, y0 + h)]


class TestUnifiedRuleResolver(unittest.TestCase):
    def setUp(self) -> None:
        self.catalog = _seed_catalog()
        self.drawing_id = str(uuid4())

    def test_normalization_and_unset_codes(self) -> None:
        for raw in (None, "", "   ", "none", "NONE", "untyped", "UNTYPED", "unknown"):
            self.assertTrue(is_room_type_unset(raw), repr(raw))
        self.assertEqual(normalize_room_type("  OFFICE "), "office")
        self.assertEqual(normalize_room_type("Kitchen"), "kitchen")
        self.assertFalse(is_room_type_unset("office"))
        self.assertFalse(is_room_type_unset("KITCHEN"))

    def test_matches_by_room_type_case_whitespace_and_height(self) -> None:
        kitchen_low = _resolved_from_catalog(
            self.catalog, room_type="  KiTcHeN ", height_m=3.0
        )
        self.assertEqual(kitchen_low.rule_id, "KITCHEN_HEAT_GRID_H_3_5")
        self.assertEqual(kitchen_low.device_type, "heat_detector")
        self.assertEqual(kitchen_low.max_area_m2, 25.0)
        self.assertEqual(kitchen_low.max_spacing_m, 5.0)
        self.assertEqual(kitchen_low.max_wall_dist_m, 2.5)
        self.assertEqual(kitchen_low.min_wall_dist_m, 0.5)
        self.assertEqual(kitchen_low.min_wall_dist_source, "rule_conditions")

        kitchen_mid = _resolved_from_catalog(
            self.catalog, room_type="KITCHEN", height_m=4.5
        )
        self.assertEqual(kitchen_mid.rule_id, "KITCHEN_HEAT_GRID_H_3_5_6")
        self.assertEqual(kitchen_mid.max_wall_dist_m, 2.0)

        for rt in ("OFFICE", "storage", "Sleeping_Room", "CORRIDOR"):
            resolved = _resolved_from_catalog(self.catalog, room_type=rt, height_m=3.0)
            self.assertEqual(resolved.rule_id, "SMOKE_GRID_HEIGHT_3_5")
            self.assertEqual(resolved.device_type, "smoke_detector")
            self.assertEqual(resolved.max_wall_dist_m, 4.5)

    def test_untyped_room_emits_insufficient_data_without_fallback_rule(self) -> None:
        for raw_type in (None, "", "NONE", "untyped", "unknown"):
            with self.subTest(room_type=raw_type):
                room = _room_row(
                    "r-untyped", "R104_UNTYPED", raw_type, 3.0, _rect(6, 6)
                )
                # Placer MUST skip and never apply another room type's rule.
                outcomes = place_detector_targets(
                    build_placement_targets([room], []),
                    self.catalog,
                    unit_scale_m=1.0,
                )
                self.assertEqual(len(outcomes), 1)
                self.assertEqual(outcomes[0].status, INSUFFICIENT_DATA)
                self.assertEqual(outcomes[0].devices, [])
                self.assertIsNone(outcomes[0].rule)
                self.assertIn("недостатньо даних", (outcomes[0].reason or "").lower())
                self.assertEqual(outcomes[0].reason, REASON_ROOM_TYPE_UNKNOWN)

                summary = summarize_outcomes(outcomes)
                self.assertEqual(summary["placement_status"], INSUFFICIENT_DATA)
                self.assertEqual(summary["rooms"][0]["rule_id"], None)
                self.assertEqual(summary["rooms"][0]["device_count"], 0)

                # Checker MUST emit insufficient_data with ruleId=None and NO
                # detector findings from OFFICE/generic smoke rule fallback.
                findings = evaluate_drawing_findings(
                    drawing_id=self.drawing_id,
                    room_rows=[room],
                    device_rows=[],
                    rule_rows=self.catalog,
                    unit_scale_m=1.0,
                    exits_available=False,
                    passages_available=False,
                )
                missing_type_findings = [
                    f for f in findings if "тип приміщення" in f.message.lower()
                ]
                self.assertEqual(len(missing_type_findings), 1)
                mf = missing_type_findings[0]
                self.assertEqual(mf.severity, FindingSeverity.insufficient_data)
                self.assertIsNone(mf.ruleId)
                self.assertIn("недостатньо даних", mf.message.lower())
                self.assertFalse(
                    any("пожежні сповіщувачі" in f.message.lower() for f in findings),
                    "Untyped room must not fall back to smoke/OFFICE detector rule",
                )

    def test_null_height_bounds_match_and_null_room_height_does_not(self) -> None:
        unbounded = _rule_row(
            rule_id="SMOKE_UNBOUNDED",
            device_type="smoke_detector",
            value=9.0,
            max_area=80.0,
            room_types=["corridor"],
            min_height_m=None,
            max_height_m=None,
        )
        # Unbounded height rule matches even when room_height_m is None.
        matched = select_rule_for_room(
            [unbounded],
            device_type="smoke_detector",
            room_type="corridor",
            room_height_m=None,
        )
        self.assertIsNotNone(matched)
        assert matched is not None
        self.assertEqual(matched.rule_id, "SMOKE_UNBOUNDED")

        # Height-bounded rule must NOT match when room_height_m is None.
        bounded_match = select_rule_for_room(
            self.catalog,
            device_type="smoke_detector",
            room_type="office",
            room_height_m=None,
        )
        self.assertIsNone(bounded_match)

    def test_rule_code_and_uuid_populated_across_room_types(self) -> None:
        for rt, expected_code in (
            ("OFFICE", "SMOKE_GRID_HEIGHT_3_5"),
            ("KITCHEN", "KITCHEN_HEAT_GRID_H_3_5"),
            ("STORAGE", "SMOKE_GRID_HEIGHT_3_5"),
            ("SLEEPING_ROOM", "SMOKE_GRID_HEIGHT_3_5"),
            ("CORRIDOR", "SMOKE_GRID_HEIGHT_3_5"),
        ):
            with self.subTest(room_type=rt):
                expected_uuid = next(
                    r["id"] for r in self.catalog if r["rule_id"] == expected_code
                )
                room = _room_row("r1", rt, rt, 3.0, _rect(6, 6))
                findings = evaluate_drawing_findings(
                    drawing_id=self.drawing_id,
                    room_rows=[room],
                    device_rows=[],
                    rule_rows=self.catalog,
                    unit_scale_m=1.0,
                    exits_available=False,
                    passages_available=False,
                )
                det_missing = [
                    f
                    for f in findings
                    if f.severity == FindingSeverity.critical
                    and "відсутні пожежні сповіщувачі" in f.message
                ]
                self.assertEqual(len(det_missing), 1)
                self.assertEqual(det_missing[0].ruleId, expected_uuid)
                self.assertEqual(
                    (det_missing[0].details or {}).get("ruleCode"), expected_code
                )

    def test_min_wall_dist_fallback_when_absent_from_rules(self) -> None:
        bare_rule = _rule_row(
            rule_id="SMOKE_NO_WALL_ROW",
            device_type="smoke_detector",
            value=9.0,
            max_area=80.0,
            min_clearance=None,
        )
        grid = select_rule_for_room(
            [bare_rule],
            device_type="smoke_detector",
            room_type="office",
            room_height_m=3.0,
        )
        assert grid is not None
        resolved = build_resolved_detector_rule(
            [bare_rule],
            grid_rule=grid,
            wall_rule=None,
            room_type="office",
            height_m=3.0,
        )
        self.assertEqual(resolved.max_wall_dist_m, 4.5)  # derived from 9.0 / 2
        self.assertEqual(resolved.min_wall_dist_m, DEFAULT_MIN_WALL_CLEARANCE_M)
        self.assertEqual(resolved.min_wall_dist_source, "default_config")


class TestCoverageAndAutoPlacement(unittest.TestCase):
    def setUp(self) -> None:
        self.catalog = _seed_catalog()

    def _place_and_check(
        self,
        coords: list[tuple[float, float]],
        *,
        room_type: str = "office",
        height_m: float = 3.0,
    ) -> tuple[list[tuple[float, float]], Any]:
        params = _resolved_from_catalog(
            self.catalog, room_type=room_type, height_m=height_m
        )
        pts, cov, warns = place_detectors_for_coverage(coords, params)
        del warns
        # Re-evaluate with evaluate_coverage to confirm place -> check agreement.
        check = evaluate_coverage(coords, pts, params)
        self.assertEqual(
            check.violations,
            (),
            f"Expected 0 violations for {room_type} {coords}, got {check.violations}",
        )
        return pts, check

    def test_6x6_smoke_places_1_centered_detector(self) -> None:
        pts, check = self._place_and_check(_rect(6, 6), room_type="office")
        self.assertEqual(len(pts), 1)
        self.assertAlmostEqual(pts[0][0], 3.0, places=2)
        self.assertAlmostEqual(pts[0][1], 3.0, places=2)
        self.assertTrue(check.coverage_complete)

    def test_6x6_kitchen_heat_satisfies_independent_wall_rule(self) -> None:
        # With explicit KITCHEN_HEAT_WALL_H_3_5 (max_wall_distance_m = 2.5 m)
        # enforced independently of R_eff disk coverage, a 6x6 room needs 2x2 = 4
        # detectors so perpendicular distance to every wall is 1.5 <= 2.5 m.
        pts, check = self._place_and_check(_rect(6, 6), room_type="kitchen")
        self.assertEqual(len(pts), 4)
        self.assertTrue(check.coverage_complete)
        self.assertLessEqual(check.area_per_detector_m2 or 0.0, 25.0)
        self.assertLessEqual(check.max_spacing_measured_m, 5.0 + 1e-4)
        self.assertLessEqual(check.max_wall_segment_distance_m, 2.5 + 1e-4)

    def test_5x18_smoke_oleg_case_places_2_detectors(self) -> None:
        pts, check = self._place_and_check(_rect(5, 18), room_type="office")
        self.assertEqual(len(pts), 2)
        self.assertLessEqual(check.max_spacing_measured_m, 9.0 + 1e-4)
        self.assertTrue(check.coverage_complete)

    def test_10x8_smoke_auto_upgrades_from_1_to_2_detectors(self) -> None:
        # 1 centered detector at (5, 4) misses corners: sqrt(25+16)=6.403 > 6.364.
        pts, check = self._place_and_check(_rect(10, 8), room_type="office")
        self.assertEqual(len(pts), 2)
        self.assertTrue(check.coverage_complete)
        self.assertEqual(check.violations, ())

    def test_l_shape_138m2_los_blocks_through_reentrant_corner(self) -> None:
        # L-shape 138 m2: 12x12 = 144 minus 2x3 notch? Build exact 138 m2 L-shape:
        # Base 15x6 = 90 m2 + wing 6x8 = 48 m2 -> total 138 m2.
        l_coords = [(0, 0), (15, 0), (15, 6), (6, 6), (6, 14), (0, 14)]
        poly = Polygon(l_coords)
        self.assertAlmostEqual(poly.area, 138.0)
        params = _resolved_from_catalog(self.catalog, room_type="office", height_m=3.0)

        # Verify LOS actually clips visibility behind re-entrant corner (6, 6).
        vis = visible_zone(poly, (12.0, 3.0), params.effective_coverage_radius_m)
        self.assertFalse(
            vis.covers(Point(5.0, 8.0)),
            "LOS must block visibility through solid re-entrant corner",
        )

        pts, check = self._place_and_check(l_coords, room_type="office")
        self.assertGreaterEqual(len(pts), math.ceil(138.0 / 80.0))
        self.assertTrue(check.coverage_complete)

    def test_triangle_50m2_and_chamfer_and_protrusion_shapes(self) -> None:
        shapes = {
            "R301_TRIANGLE_WING_50m2": [(0, 0), (10, 0), (0, 10)],
            "R304_CHAMFERED_78m2": [(0, 0), (10, 0), (10, 6), (8, 8), (0, 8)],
            "chamfer_22m2": [(0, 0), (6, 0), (6, 2), (4, 4), (0, 4)],
            "protrusion_8x3_24m2": [(0, 0), (8, 0), (8, 3), (0, 3)],
            "R305_PROTRUSION_64m2": [
                (0, 0),
                (10, 0),
                (10, 4),
                (12, 4),
                (12, 8),
                (10, 8),
                (10, 6),
                (0, 6),
            ],
        }
        for name, coords in shapes.items():
            with self.subTest(shape=name):
                pts, check = self._place_and_check(coords, room_type="office")
                self.assertGreaterEqual(len(pts), 1)
                self.assertTrue(check.coverage_complete)

    def test_narrow_room_empty_safe_zone_uses_fallback_without_crash(self) -> None:
        # Width 0.6 m < 2 * 0.5 m -> buffer(-0.5) is empty.
        narrow = _rect(0.6, 8.0)
        params = _resolved_from_catalog(
            self.catalog, room_type="corridor", height_m=3.0
        )
        pts, check, warns = place_detectors_for_coverage(narrow, params)
        self.assertGreaterEqual(len(pts), 1)
        self.assertTrue(check.safe_zone_empty)
        self.assertTrue(len(warns) >= 1)
        self.assertTrue(all(Polygon(narrow).covers(Point(p)) for p in pts))

    def test_hole_blocks_line_of_sight(self) -> None:
        # Room 12x12 with a 4x4 structural core hole in the middle.
        poly = Polygon(
            [(0, 0), (12, 0), (12, 12), (0, 12)],
            holes=[[(4, 4), (8, 4), (8, 8), (4, 8)]],
        )
        vis = visible_zone(poly, (6.0, 2.0), 10.0)
        self.assertFalse(vis.covers(Point(6.0, 10.0)))

    def test_negative_regression_remove_detector_and_close_to_wall(self) -> None:
        drawing_id = str(uuid4())
        kitchen_rule = next(
            r for r in self.catalog if r["rule_id"] == "KITCHEN_HEAT_GRID_H_3_5"
        )
        smoke_rule = next(
            r for r in self.catalog if r["rule_id"] == "SMOKE_GRID_HEIGHT_3_5"
        )
        sounder = {
            "id": "s1",
            "room_id": "k1",
            "type": "sounder",
            "x": 3.0,
            "y": 3.0,
        }

        # 1. R102_KITCHEN (6x6) with only 1 heat detector -> area + coverage critical
        kitchen = _room_row("k1", "R102_KITCHEN", "kitchen", 3.0, _rect(6, 6))
        findings_k = evaluate_drawing_findings(
            drawing_id=drawing_id,
            room_rows=[kitchen],
            device_rows=[
                {
                    "id": "h1",
                    "room_id": "k1",
                    "type": "heat_detector",
                    "x": 3.0,
                    "y": 3.0,
                },
                sounder,
            ],
            rule_rows=self.catalog,
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        crit_k = [f for f in findings_k if f.severity == FindingSeverity.critical]
        self.assertGreaterEqual(len(crit_k), 2)
        self.assertTrue(
            all(
                f.ruleId == kitchen_rule["id"]
                and (f.details or {}).get("ruleCode") == "KITCHEN_HEAT_GRID_H_3_5"
                for f in crit_k
                if "відстань від стіни" not in f.message.lower()
            )
        )

        # 2. R302_RECT_5M_WIDE (5x18) with only 1 smoke detector -> area + coverage
        wide = _room_row("w1", "R302_RECT_5M_WIDE", "office", 3.0, _rect(5, 18))
        findings_w = evaluate_drawing_findings(
            drawing_id=drawing_id,
            room_rows=[wide],
            device_rows=[
                {
                    "id": "d1",
                    "room_id": "w1",
                    "type": "smoke_detector",
                    "x": 2.5,
                    "y": 9.0,
                },
                {"id": "s2", "room_id": "w1", "type": "sounder", "x": 2.5, "y": 9.0},
            ],
            rule_rows=self.catalog,
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        crit_w = [f for f in findings_w if f.severity == FindingSeverity.critical]
        self.assertTrue(any("Площа на один" in f.message for f in crit_w))
        self.assertTrue(any("Неповне покриття" in f.message for f in crit_w))
        self.assertTrue(
            all(
                f.ruleId == smoke_rule["id"]
                and (f.details or {}).get("ruleCode") == "SMOKE_GRID_HEIGHT_3_5"
                for f in crit_w
                if "відстань від стіни" not in f.message.lower()
            )
        )

        # 3. Detector moved to 0.2 m from wall -> min_clearance warning with ruleCode
        office = _room_row("o1", "R101_OFFICE", "office", 3.0, _rect(6, 6))
        findings_wall = evaluate_drawing_findings(
            drawing_id=drawing_id,
            room_rows=[office],
            device_rows=[
                {
                    "id": "d-close",
                    "room_id": "o1",
                    "type": "smoke_detector",
                    "x": 3.0,
                    "y": 0.2,
                },
                {"id": "s3", "room_id": "o1", "type": "sounder", "x": 3.0, "y": 3.0},
            ],
            rule_rows=self.catalog,
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        wall_warns = [
            f
            for f in findings_wall
            if f.severity == FindingSeverity.warning and f.deviceId == "d-close"
        ]
        self.assertEqual(len(wall_warns), 1)
        self.assertEqual(
            (wall_warns[0].details or {}).get("ruleCode"), "SMOKE_WALL_CLEARANCE"
        )


class TestBIM258SyntheticBuildings(unittest.TestCase):
    """End-to-end place -> check across all 3 BIM-258 building specifications."""

    def setUp(self) -> None:
        self.catalog = _seed_catalog()

    def _run_building(
        self,
        rooms: list[dict[str, Any]],
    ) -> tuple[list[Any], list[Any]]:
        drawing_id = str(uuid4())
        targets = build_placement_targets(rooms, [])
        outcomes = place_detector_targets(targets, self.catalog, unit_scale_m=1.0)
        devices: list[dict[str, Any]] = []
        for out in outcomes:
            assert out.target.room_id is not None
            for d in out.devices:
                devices.append(
                    {
                        "id": str(uuid4()),
                        "drawing_id": drawing_id,
                        "room_id": out.target.room_id,
                        "rule_id": d.rule_id,
                        "type": out.rule.device_type if out.rule else "smoke_detector",
                        "x": d.x,
                        "y": d.y,
                    }
                )
        # Add one sounder per room center so detector findings are isolated.
        for r in rooms:
            rep = Polygon(
                [(p["x"], p["y"]) for p in r["polygon"]]
            ).representative_point()
            devices.append(
                {
                    "id": str(uuid4()),
                    "drawing_id": drawing_id,
                    "room_id": r["id"],
                    "type": "sounder",
                    "x": rep.x,
                    "y": rep.y,
                }
            )

        findings = evaluate_drawing_findings(
            drawing_id=drawing_id,
            room_rows=rooms,
            device_rows=devices,
            rule_rows=self.catalog,
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        return outcomes, findings

    def _assert_zero_detector_violations(
        self, rooms: list[dict[str, Any]], findings: list[Any]
    ) -> None:
        typed_ids = {r["id"] for r in rooms if not is_room_type_unset(r["type"])}
        bad = [
            f
            for f in findings
            if f.roomId in typed_ids and f.severity == FindingSeverity.critical
        ]
        self.assertEqual(bad, [], f"Unexpected critical violations: {bad}")
        wall_bad = [
            f
            for f in findings
            if f.roomId in typed_ids
            and f.severity == FindingSeverity.warning
            and "відступ" in f.message.lower()
        ]
        self.assertEqual(
            wall_bad, [], f"Unexpected wall-clearance warnings: {wall_bad}"
        )

    def test_building_01_same_area_36m2_h3m(self) -> None:
        rooms = [
            _room_row("r101", "R101_OFFICE", "office", 3.0, _rect(6, 6, 0, 0)),
            _room_row("r102", "R102_KITCHEN", "kitchen", 3.0, _rect(6, 6, 6, 0)),
            _room_row("r103", "R103_STORAGE", "storage", 3.0, _rect(6, 6, 12, 0)),
            _room_row("r104", "R104_UNTYPED", None, 3.0, _rect(6, 6, 0, 6)),
        ]
        outcomes, findings = self._run_building(rooms)
        by_id = {o.target.room_id: o for o in outcomes}

        self.assertEqual(by_id["r101"].status, PLACED)
        self.assertEqual(len(by_id["r101"].devices), 1)
        self.assertEqual(by_id["r102"].status, PLACED)
        self.assertEqual(by_id["r102"].rule.device_type, "heat_detector")
        # Independent max_wall_distance_m = 2.5 m on 6x6 kitchen requires 2x2 = 4
        # (2 detectors at (1.5, 3) & (4.5, 3) are 3.0 m from top/bottom walls).
        self.assertEqual(len(by_id["r102"].devices), 4)
        self.assertEqual(by_id["r103"].status, PLACED)
        self.assertEqual(len(by_id["r103"].devices), 1)
        self.assertEqual(by_id["r104"].status, INSUFFICIENT_DATA)
        self.assertEqual(by_id["r104"].devices, [])

        self._assert_zero_detector_violations(rooms, findings)
        untyped_findings = [f for f in findings if f.roomId == "r104"]
        self.assertTrue(
            any(
                f.severity == FindingSeverity.insufficient_data
                and f.ruleId is None
                and "недостатньо даних" in f.message.lower()
                for f in untyped_findings
            )
        )

    def test_building_02_chamfer_protrusion_48m2_h32m(self) -> None:
        rooms = [
            _room_row("r201", "R201_OFFICE", "office", 3.2, _rect(8, 6, 0, 0)),
            _room_row("r202", "R202_BEDROOM", "sleeping_room", 3.2, _rect(8, 6, 8, 0)),
            _room_row("r203", "R203_STORAGE", "storage", 3.2, _rect(8, 6, 16, 0)),
            _room_row("r204", "R204_UNTYPED", "", 3.2, _rect(8, 6, 0, 6)),
            _room_row(
                "r205",
                "R205_PROTRUSION_ROOM",
                "office",
                3.2,
                [(8, 6), (14, 6), (14, 12), (16, 12), (16, 14), (8, 14)],
            ),
            _room_row(
                "r206",
                "R206_CHAMFER_ROOM",
                "office",
                3.2,
                [(16, 6), (22, 6), (24, 8), (24, 14), (16, 14)],
            ),
        ]
        outcomes, findings = self._run_building(rooms)
        by_id = {o.target.room_id: o for o in outcomes}
        self.assertEqual(by_id["r204"].status, INSUFFICIENT_DATA)
        self.assertEqual(by_id["r204"].devices, [])
        for rid in ("r201", "r202", "r203", "r205", "r206"):
            self.assertEqual(by_id[rid].status, PLACED)
            self.assertGreaterEqual(len(by_id[rid].devices), 1)
        self._assert_zero_detector_violations(rooms, findings)
        self.assertTrue(
            any(
                f.roomId == "r204"
                and f.severity == FindingSeverity.insufficient_data
                and f.ruleId is None
                and "недостатньо даних" in f.message.lower()
                for f in findings
            )
        )

    def test_building_03_irregular_and_5m_wide_room(self) -> None:
        rooms = [
            _room_row(
                "r301",
                "R301_TRIANGLE_WING",
                "office",
                3.0,
                [(0, 0), (10, 0), (0, 10)],
            ),
            _room_row(
                "r302",
                "R302_RECT_5M_WIDE",
                "office",
                3.0,
                _rect(5, 18, 12, 0),
            ),
            _room_row(
                "r303",
                "R303_LSHAPE_HALL",
                "hall",
                3.0,
                [(20, 0), (35, 0), (35, 6), (26, 6), (26, 14), (20, 14)],
            ),
            _room_row(
                "r304",
                "R304_CHAMFERED",
                "office",
                3.0,
                [(0, 16), (10, 16), (10, 22), (8, 24), (0, 24)],
            ),
            _room_row(
                "r305",
                "R305_PROTRUSION",
                "office",
                3.0,
                [
                    (12, 20),
                    (22, 20),
                    (22, 24),
                    (24, 24),
                    (24, 28),
                    (22, 28),
                    (22, 26),
                    (12, 26),
                ],
            ),
        ]
        outcomes, findings = self._run_building(rooms)
        by_id = {o.target.room_id: o for o in outcomes}
        self.assertEqual(len(by_id["r302"].devices), 2)
        self.assertGreaterEqual(len(by_id["r303"].devices), 2)
        for rid in ("r301", "r302", "r303", "r304", "r305"):
            self.assertEqual(by_id[rid].status, PLACED)
        self._assert_zero_detector_violations(rooms, findings)


class TestReviewBlockerRegressions(unittest.TestCase):
    """Regression tests for the three [P1] reviewer blockers on aff393f."""

    def setUp(self) -> None:
        self.catalog = _seed_catalog()
        self.drawing_id = str(uuid4())
        self.smoke_rule = next(
            r for r in self.catalog if r["rule_id"] == "SMOKE_GRID_HEIGHT_3_5"
        )
        self.kitchen_grid_rule = next(
            r for r in self.catalog if r["rule_id"] == "KITCHEN_HEAT_GRID_H_3_5"
        )
        self.kitchen_wall_rule = next(
            r for r in self.catalog if r["rule_id"] == "KITCHEN_HEAT_WALL_H_3_5"
        )

    def test_p1_difference_failure_never_reports_complete_coverage(self) -> None:
        office = _room_row("o-diff", "Office", "office", 3.0, _rect(6, 6))
        devices = [
            {
                "id": "d1",
                "room_id": "o-diff",
                "type": "smoke_detector",
                "x": 3.0,
                "y": 3.0,
            },
            {"id": "s1", "room_id": "o-diff", "type": "sounder", "x": 3.0, "y": 3.0},
        ]

        # Normal valid room passes cleanly.
        clean = evaluate_drawing_findings(
            drawing_id=self.drawing_id,
            room_rows=[office],
            device_rows=devices,
            rule_rows=self.catalog,
            unit_scale_m=1.0,
        )
        self.assertEqual(clean, [])

        # Inject exception into poly.difference -> MUST NOT report 100% / clean pass.
        # Omit sounder during fault injection so out-of-scope sounder code is not
        # triggered by the global Polygon.difference patch.
        detector_only = [devices[0]]
        with patch.object(
            Polygon, "difference", side_effect=RuntimeError("topology boom")
        ):
            params = _resolved_from_catalog(
                self.catalog, room_type="office", height_m=3.0
            )
            cov = evaluate_coverage(_rect(6, 6), [(3.0, 3.0)], params)
            self.assertTrue(cov.coverage_check_failed)
            self.assertFalse(cov.coverage_complete)
            self.assertEqual(cov.coverage_ratio, 0.0)
            self.assertIsNotNone(cov.error)

            findings = evaluate_drawing_findings(
                drawing_id=self.drawing_id,
                room_rows=[office],
                device_rows=detector_only,
                rule_rows=self.catalog,
                unit_scale_m=1.0,
                exits_available=False,
                passages_available=False,
            )

        failed = [
            f
            for f in findings
            if f.severity == FindingSeverity.insufficient_data
            and "не вдалося перевірити покриття" in f.message.lower()
        ]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0].ruleId, self.smoke_rule["id"])
        self.assertEqual(
            (failed[0].details or {}).get("ruleCode"), "SMOKE_GRID_HEIGHT_3_5"
        )

    def test_p1_double_los_shadow_wedge_failure_never_returns_unclipped_disk(
        self,
    ) -> None:
        l_coords = [(0, 0), (15, 0), (15, 6), (6, 6), (6, 14), (0, 14)]
        l_poly = Polygon(l_coords)
        l_room = _room_row("l-los", "R303_LSHAPE_HALL", "hall", 3.0, l_coords)
        devices = [
            {
                "id": "d1",
                "room_id": "l-los",
                "type": "smoke_detector",
                "x": 12.0,
                "y": 3.0,
            },
            {"id": "s1", "room_id": "l-los", "type": "sounder", "x": 12.0, "y": 3.0},
        ]
        params = _resolved_from_catalog(self.catalog, room_type="hall", height_m=3.0)

        with patch(
            "src.modules.placement.coverage.unary_union",
            side_effect=RuntimeError("wedge union failed"),
        ):
            with self.assertRaises(GeometryCheckError):
                visible_zone(l_poly, (12.0, 3.0), params.effective_coverage_radius_m)

            cov = evaluate_coverage(l_poly, [(12.0, 3.0)], params)
            self.assertTrue(cov.coverage_check_failed)
            self.assertFalse(cov.coverage_complete)
            self.assertEqual(cov.coverage_ratio, 0.0)

            findings = evaluate_drawing_findings(
                drawing_id=self.drawing_id,
                room_rows=[l_room],
                device_rows=devices,
                rule_rows=self.catalog,
                unit_scale_m=1.0,
                exits_available=False,
                passages_available=False,
            )

            outcomes = place_detector_targets(
                build_placement_targets([l_room], []),
                self.catalog,
                unit_scale_m=1.0,
            )

        failed = [
            f
            for f in findings
            if f.severity == FindingSeverity.insufficient_data
            and "не вдалося перевірити покриття" in f.message.lower()
        ]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0].ruleId, self.smoke_rule["id"])
        self.assertEqual(
            (failed[0].details or {}).get("ruleCode"), "SMOKE_GRID_HEIGHT_3_5"
        )
        self.assertEqual(outcomes[0].status, INSUFFICIENT_DATA)
        self.assertEqual(outcomes[0].devices, [])
        self.assertIsNone(outcomes[0].coverage_ratio)

    def test_p1_unified_acceptance_10x8_single_detector_flagged_by_checker(
        self,
    ) -> None:
        room = _room_row("r-10x8", "Office 10x8", "office", 3.0, _rect(10, 8))
        sounder = {
            "id": "s1",
            "room_id": "r-10x8",
            "type": "sounder",
            "x": 5.0,
            "y": 4.0,
        }

        # Negative: 1 centered detector at (5, 4) falls ~3.9 cm short of corners
        # (6.403 > 6.364) and MUST fail BOTH evaluate_coverage default AND checker.
        params = _resolved_from_catalog(self.catalog, room_type="office", height_m=3.0)
        cov_one = evaluate_coverage(_rect(10, 8), [(5.0, 4.0)], params)
        self.assertFalse(cov_one.coverage_complete)
        self.assertTrue(any(v.code == "coverage" for v in cov_one.violations))

        findings_one = evaluate_drawing_findings(
            drawing_id=self.drawing_id,
            room_rows=[room],
            device_rows=[
                {
                    "id": "d1",
                    "room_id": "r-10x8",
                    "type": "smoke_detector",
                    "x": 5.0,
                    "y": 4.0,
                },
                sounder,
            ],
            rule_rows=self.catalog,
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        cov_findings = [
            f
            for f in findings_one
            if f.severity == FindingSeverity.critical
            and "неповне покриття" in f.message.lower()
        ]
        self.assertEqual(len(cov_findings), 1)
        self.assertEqual(cov_findings[0].ruleId, self.smoke_rule["id"])
        self.assertEqual(
            (cov_findings[0].details or {}).get("ruleCode"), "SMOKE_GRID_HEIGHT_3_5"
        )

        # Positive: 2 symmetric detectors at (2.5, 4) and (7.5, 4) pass cleanly.
        findings_two = evaluate_drawing_findings(
            drawing_id=self.drawing_id,
            room_rows=[room],
            device_rows=[
                {
                    "id": "d1",
                    "room_id": "r-10x8",
                    "type": "smoke_detector",
                    "x": 2.5,
                    "y": 4.0,
                },
                {
                    "id": "d2",
                    "room_id": "r-10x8",
                    "type": "smoke_detector",
                    "x": 7.5,
                    "y": 4.0,
                },
                sounder,
            ],
            rule_rows=self.catalog,
            unit_scale_m=1.0,
        )
        self.assertEqual(findings_two, [])

    def test_p1_independent_max_wall_distance_enforced_even_when_disk_complete(
        self,
    ) -> None:
        kitchen = _room_row("k-wall", "R102_KITCHEN", "kitchen", 3.0, _rect(6, 6))
        sounder = {
            "id": "s1",
            "room_id": "k-wall",
            "type": "sounder",
            "x": 3.0,
            "y": 3.0,
        }
        params = _resolved_from_catalog(self.catalog, room_type="kitchen", height_m=3.0)

        # Counterexample: (1.5, 3) and (4.5, 3) cover the 6x6 disk (3.354 <= 3.536),
        # yet perpendicular distance to top/bottom walls is 3.0 > 2.5 m.
        two_pts = [(1.5, 3.0), (4.5, 3.0)]
        cov_two = evaluate_coverage(_rect(6, 6), two_pts, params)
        self.assertTrue(cov_two.coverage_complete)
        self.assertGreater(cov_two.max_wall_segment_distance_m, 2.5)
        self.assertTrue(any(v.code == "max_wall_dist" for v in cov_two.violations))

        findings_two = evaluate_drawing_findings(
            drawing_id=self.drawing_id,
            room_rows=[kitchen],
            device_rows=[
                {
                    "id": "h1",
                    "room_id": "k-wall",
                    "type": "heat_detector",
                    "x": 1.5,
                    "y": 3.0,
                },
                {
                    "id": "h2",
                    "room_id": "k-wall",
                    "type": "heat_detector",
                    "x": 4.5,
                    "y": 3.0,
                },
                sounder,
            ],
            rule_rows=self.catalog,
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        wall_findings = [
            f
            for f in findings_two
            if f.severity == FindingSeverity.critical
            and "відстань від стіни" in f.message.lower()
        ]
        self.assertEqual(len(wall_findings), 1)
        self.assertEqual(wall_findings[0].ruleId, self.kitchen_wall_rule["id"])
        self.assertEqual(
            (wall_findings[0].details or {}).get("ruleCode"), "KITCHEN_HEAT_WALL_H_3_5"
        )

        # Positive: 2x2 grid satisfies disk coverage AND max_wall_distance_m <= 2.5.
        four_pts = [(1.5, 1.5), (4.5, 1.5), (1.5, 4.5), (4.5, 4.5)]
        cov_four = evaluate_coverage(_rect(6, 6), four_pts, params)
        self.assertTrue(cov_four.coverage_complete)
        self.assertLessEqual(cov_four.max_wall_segment_distance_m, 2.5 + 1e-4)
        self.assertEqual(cov_four.violations, ())

        findings_four = evaluate_drawing_findings(
            drawing_id=self.drawing_id,
            room_rows=[kitchen],
            device_rows=[
                {
                    "id": f"h{i}",
                    "room_id": "k-wall",
                    "type": "heat_detector",
                    "x": x,
                    "y": y,
                }
                for i, (x, y) in enumerate(four_pts, start=1)
            ]
            + [sounder],
            rule_rows=self.catalog,
            unit_scale_m=1.0,
            exits_available=False,
            passages_available=False,
        )
        crit_or_wall = [
            f
            for f in findings_four
            if f.severity == FindingSeverity.critical
            or (
                f.severity == FindingSeverity.warning and "відступ" in f.message.lower()
            )
        ]
        self.assertEqual(crit_or_wall, [])


if __name__ == "__main__":
    unittest.main()
