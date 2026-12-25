"""Full-pipeline tests verifying coverage evaluator rejections propagate through
all layers: evaluator -> outcome -> placement_report -> DB persistence ->
reload (GET) -> DXF export -> UI banner trigger status.
"""

from __future__ import annotations

import io
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch
from uuid import uuid4

import ezdxf
from fastapi.testclient import TestClient
from shapely.geometry import Polygon

API_DIR = Path(__file__).resolve().parent.parent
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from src.core.auth import CurrentUser, get_current_user  # noqa: E402
from src.infrastructure.supabase import get_supabase_client  # noqa: E402
from src.main import app  # noqa: E402
from src.modules.cad.writer import (  # noqa: E402
    FACP_LAYER_NAME,
    LAYER_NAME,
    SOUNDER_LAYER_NAME,
)
from src.modules.placement.coverage import (  # noqa: E402
    CoverageResult,
    CoverageViolation,
    ResolvedDetectorRule,
    evaluate_coverage,
    place_detectors_for_coverage,
)
from src.modules.placement.service import (  # noqa: E402
    NEEDS_REVIEW,
    PLACED,
    PLACEMENT_COMPLETE,
    PLACEMENT_INSUFFICIENT_DATA,
    PLACEMENT_PARTIAL,
    RuleRecord,
    place_devices_from_rule,
)
from tests.fakes import FakeTable, fake_supabase  # noqa: E402


def _make_source_dxf_bytes() -> bytes:
    """Create a minimal valid DXF in meters."""
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6  # meters
    msp = doc.modelspace()
    msp.add_lwpolyline([(0, 0), (20, 0), (20, 10), (0, 10)], close=True)
    buf = io.StringIO()
    doc.write(buf)
    return buf.getvalue().encode("utf-8")


class _FakeStorageBucket:
    def __init__(self, initial: dict[str, bytes]) -> None:
        self.files: dict[str, bytes] = dict(initial)

    def download(self, path: str) -> bytes:
        return self.files[path]

    def upload(
        self,
        *,
        path: str,
        file: str,
        file_options: dict[str, Any] | None = None,
    ) -> dict[str, str]:
        _ = file_options
        self.files[path] = Path(file).read_bytes()
        return {"path": path}

    def create_signed_url(self, path: str, expires_in: int) -> dict[str, str]:
        _ = expires_in
        return {"signedUrl": f"https://storage.example.test/{path}?token=test"}


def _parse_dxf_inserts_by_layer(
    dxf_bytes: bytes,
) -> dict[str, list[tuple[float, float]]]:
    # Match text-mode readfile on both Windows CRLF and Unix LF exports.
    doc = ezdxf.read(io.StringIO(dxf_bytes.decode("utf-8"), newline=None))
    by_layer: dict[str, list[tuple[float, float]]] = {}
    for entity in doc.modelspace().query("INSERT"):
        layer = str(entity.dxf.layer)
        ins = entity.dxf.insert
        by_layer.setdefault(layer, []).append((float(ins.x), float(ins.y)))
    return by_layer


def _rect_poly(
    x0: float, y0: float, x1: float, y1: float
) -> list[dict[str, float]]:
    return [
        {"x": x0, "y": y0},
        {"x": x1, "y": y0},
        {"x": x1, "y": y1},
        {"x": x0, "y": y1},
    ]


def _rule_row(
    *,
    rule_id: str,
    device_type: str = "smoke_detector",
    value_kind: str = "max_grid_spacing_m",
    value: float = 9.0,
    max_area: float | None = 80.0,
    min_clearance: float | None = None,
    min_height_m: float | None = None,
    max_height_m: float | None = 3.5,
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
        "room_types": [],
        "min_height_m": min_height_m,
        "max_height_m": max_height_m,
        "value": value,
        "threshold": value,
        "conditions": conditions,
        "document": "ДСТУ EN 54-14:2021",
        "clause": "6.5.2",
        "source_url": "https://example.test/norm",
        "status": "verified",
        "verification_status": "verified",
    }


def _make_catalog(
    *,
    max_wall_distance_m: float = 4.5,
    min_wall_clearance_m: float = 0.5,
    wall_rule_code: str = "SMOKE_WALL_CLEARANCE",
    include_sounder: bool = True,
) -> list[dict[str, Any]]:
    rows = [
        _rule_row(
            rule_id="SMOKE_GRID_HEIGHT_3_5",
            device_type="smoke_detector",
            value_kind="max_grid_spacing_m",
            value=9.0,
            max_area=80.0,
        ),
        _rule_row(
            rule_id=wall_rule_code,
            device_type="smoke_detector",
            value_kind="max_wall_distance_m",
            value=max_wall_distance_m,
            max_area=None,
            min_clearance=min_wall_clearance_m,
        ),
    ]
    if include_sounder:
        rows.append(
            _rule_row(
                rule_id="SOUNDER_PLACEMENT_TEST",
                device_type="sounder",
                value_kind="max_grid_spacing_m",
                value=25.0,
                max_area=None,
                min_height_m=None,
                max_height_m=None,
            )
        )
    return rows


def _coverage_with_wall_violation(
    poly: Polygon,
    pts: list[tuple[float, float]],
    rule_params: ResolvedDetectorRule,
    *,
    max_wall_dist_measured: float = 3.2,
    limit_m: float = 2.5,
) -> CoverageResult:
    rule_code = rule_params.wall_rule_id or rule_params.rule_id
    return CoverageResult(
        room_polygon=poly,
        detector_points=tuple(pts),
        effective_radius_m=rule_params.effective_coverage_radius_m,
        covered_geom=poly,
        uncovered_geom=Polygon(),
        room_area_m2=float(poly.area),
        covered_area_m2=float(poly.area),
        uncovered_area_m2=0.0,
        coverage_ratio=1.0,
        coverage_complete=True,
        area_per_detector_m2=float(poly.area) / len(pts),
        max_area_m2=rule_params.max_area_m2,
        min_wall_dists_m=tuple(1.0 for _ in pts),
        max_spacing_measured_m=0.0,
        spacing_checked=len(pts) >= 2,
        farthest_uncovered_point=None,
        max_uncovered_distance_m=0.0,
        violations=(
            CoverageViolation(
                code="max_wall_dist",
                details={
                    "ruleCode": rule_code,
                    "maxWallDistanceM": max_wall_dist_measured,
                    "limitM": limit_m,
                },
            ),
        ),
        safe_zone_empty=False,
        max_wall_segment_distance_m=max_wall_dist_measured,
        coverage_check_failed=False,
        error=None,
    )


class PlacementRejectionPipelineTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.user_id = str(uuid4())
        self.drawing_id = str(uuid4())
        self.source_path = f"{self.user_id}/{self.drawing_id}/source.dxf"
        self.result_path = f"{self.user_id}/{self.drawing_id}/result.dxf"

        self.catalog = _make_catalog()
        self.smoke_grid_rule = next(
            r for r in self.catalog if r["rule_id"] == "SMOKE_GRID_HEIGHT_3_5"
        )
        self.smoke_wall_rule = next(
            r for r in self.catalog if r["rule_id"] == "SMOKE_WALL_CLEARANCE"
        )

        self.drawing_row: dict[str, Any] = {
            "id": self.drawing_id,
            "owner_id": self.user_id,
            "original_file_name": "plan.dxf",
            "storage_path": self.source_path,
            "units": "m",
            "unit_scale_m": 1.0,
            "status": "processed",
            "created_at": "2026-12-22T09:00:00Z",
            "placement_report": None,
        }
        self.rooms: list[dict[str, Any]] = []
        self.devices: list[dict[str, Any]] = []

        self._build_client()

    def _build_client(self) -> None:
        self.drawings_table = FakeTable([self.drawing_row])
        self.rooms_table = FakeTable(self.rooms)
        self.devices_table = FakeTable(self.devices)
        self.rules_table = FakeTable(self.catalog)
        self.zones_table = FakeTable([])
        self.exits_table = FakeTable([])
        self.passages_table = FakeTable([])
        self.findings_table = FakeTable([])
        self.bucket = _FakeStorageBucket({self.source_path: _make_source_dxf_bytes()})

        self.tables = {
            "drawings": self.drawings_table,
            "rooms": self.rooms_table,
            "devices": self.devices_table,
            "rules": self.rules_table,
            "room_zones": self.zones_table,
            "exits": self.exits_table,
            "passages": self.passages_table,
            "findings": self.findings_table,
        }

        def replace_findings(params: dict[str, Any]) -> int:
            rows = params.get("p_findings") or []
            self.findings_table.rows[:] = list(rows)
            return len(rows)

        self.supabase: MagicMock = fake_supabase(
            self.tables,
            rpc={"replace_drawing_findings": replace_findings},
        )
        self.supabase.storage.from_.return_value = self.bucket

        app.dependency_overrides[get_current_user] = lambda: CurrentUser(
            id=self.user_id, email="engineer@example.com", role="user"
        )
        app.dependency_overrides[get_supabase_client] = lambda: self.supabase
        self.client = TestClient(app)

    def tearDown(self) -> None:
        app.dependency_overrides.clear()

    def _add_room(
        self,
        name: str,
        x0: float,
        y0: float,
        x1: float,
        y1: float,
        *,
        room_type: str = "office",
        height: float = 3.0,
    ) -> dict[str, Any]:
        coords = _rect_poly(x0, y0, x1, y1)
        row = {
            "id": str(uuid4()),
            "drawing_id": self.drawing_id,
            "name": name,
            "type": room_type,
            "height": height,
            "area": (x1 - x0) * (y1 - y0),
            "polygon": coords,
            "source": "fire_rooms",
            "confirmed": True,
        }
        self.rooms.append(row)
        return row

    def _has_point(
        self,
        points: list[tuple[float, float]],
        target: tuple[float, float],
        *,
        tol: float = 1e-3,
    ) -> bool:
        return any(
            abs(px - target[0]) <= tol and abs(py - target[1]) <= tol
            for px, py in points
        )

    def test_negative_max_wall_violation_propagates_through_all_layers(self) -> None:
        room = self._add_room("Rejected Office", 0, 0, 6, 6)
        rejected_pts = [(1.5, 3.0), (4.5, 3.0)]

        def stub_place(
            poly: Polygon, rule_params: ResolvedDetectorRule
        ) -> tuple[list[tuple[float, float]], CoverageResult, list[str]]:
            return (
                rejected_pts,
                _coverage_with_wall_violation(
                    poly,
                    rejected_pts,
                    rule_params,
                    max_wall_dist_measured=3.0,
                    limit_m=2.5,
                ),
                ["stub warning"],
            )

        with patch(
            "src.modules.placement.service.place_detectors_for_coverage",
            side_effect=stub_place,
        ):
            post_resp = self.client.post(f"/api/v1/drawings/{self.drawing_id}/place")

        self.assertEqual(post_resp.status_code, 200, post_resp.text)
        body = post_resp.json()

        # Outcome & room status must NOT be placed.
        self.assertEqual(body["status"], "processed")
        self.assertEqual(body["placement_status"], PLACEMENT_INSUFFICIENT_DATA)
        self.assertNotEqual(body["placement_status"], PLACEMENT_COMPLETE)
        self.assertEqual(body["device_count"], 0)

        (placement,) = body["placements"]
        self.assertEqual(placement["status"], NEEDS_REVIEW)
        self.assertNotEqual(placement["status"], PLACED)
        self.assertEqual(placement["device_count"], 0)
        self.assertEqual(placement["rejected_candidate_count"], 2)
        self.assertEqual(len(placement["violations"]), 1)
        violation = placement["violations"][0]
        self.assertEqual(violation["code"], "max_wall_dist")
        self.assertEqual(violation["rule_id"], self.smoke_wall_rule["id"])
        self.assertEqual(violation["ruleCode"], "SMOKE_WALL_CLEARANCE")
        self.assertEqual(violation["details"]["maxWallDistanceM"], 3.0)
        self.assertEqual(violation["details"]["limitM"], 2.5)
        self.assertIn("SMOKE_WALL_CLEARANCE", placement["reason"])
        self.assertIn("3.0", placement["reason"])
        self.assertIn("2.5", placement["reason"])

        # Skipped list drives the incomplete banner on frontend.
        (skipped,) = body["skipped"]
        self.assertEqual(skipped["room_id"], room["id"])
        self.assertEqual(skipped["status"], NEEDS_REVIEW)
        self.assertEqual(skipped["rule_id"], "SMOKE_GRID_HEIGHT_3_5")
        self.assertEqual(skipped["rule_db_id"], self.smoke_grid_rule["id"])
        self.assertEqual(skipped["rejected_candidate_count"], 2)
        self.assertEqual(skipped["violations"][0]["code"], "max_wall_dist")

        # Rejected detector points must NOT be persisted in public.devices.
        persisted_detectors = [
            d
            for d in self.devices_table.rows
            if d.get("type") in ("smoke_detector", "heat_detector")
        ]
        self.assertEqual(persisted_detectors, [])

        # DXF must NOT contain rejected detector points on SYS_FIRE_SENSORS.
        dxf_inserts = _parse_dxf_inserts_by_layer(self.bucket.files[self.result_path])
        sensor_inserts = dxf_inserts.get(LAYER_NAME, [])
        for pt in rejected_pts:
            self.assertFalse(self._has_point(sensor_inserts, pt))
        # Unaffected sounders remain exported.
        self.assertGreaterEqual(len(dxf_inserts.get(SOUNDER_LAYER_NAME, [])), 1)

        # Reload (GET) preserves needs_review status, violations, and absence of
        # rejected detector devices even though a sounder exists in the room.
        get_resp = self.client.get(f"/api/v1/drawings/{self.drawing_id}")
        self.assertEqual(get_resp.status_code, 200, get_resp.text)
        reloaded = get_resp.json()
        reloaded_report = reloaded["placementReport"]
        self.assertEqual(
            reloaded_report["placement_status"], PLACEMENT_INSUFFICIENT_DATA
        )
        self.assertEqual(reloaded_report["device_count"], 0)
        self.assertEqual(reloaded_report["skipped"][0]["status"], NEEDS_REVIEW)
        self.assertEqual(
            reloaded_report["skipped"][0]["violations"][0]["code"], "max_wall_dist"
        )
        self.assertEqual(
            reloaded_report["skipped"][0]["violations"][0]["ruleCode"],
            "SMOKE_WALL_CLEARANCE",
        )
        self.assertEqual(reloaded_report["skipped"][0]["rejected_candidate_count"], 2)
        reloaded_detectors = [
            d
            for d in reloaded["devices"]
            if d["type"] in ("smoke_detector", "heat_detector")
        ]
        self.assertEqual(reloaded_detectors, [])
        (reloaded_room,) = reloaded["rooms"]
        self.assertEqual(reloaded_room["rule_status"], NEEDS_REVIEW)
        self.assertIn("SMOKE_WALL_CLEARANCE", reloaded_room["rule_reason"])

    def test_positive_clean_candidate_persists_and_exports_dxf(self) -> None:
        self._add_room("Clean Office", 0, 0, 6, 6)
        clean_pts = [(3.0, 3.0)]

        def stub_clean(
            poly: Polygon, rule_params: ResolvedDetectorRule
        ) -> tuple[list[tuple[float, float]], CoverageResult, list[str]]:
            res = evaluate_coverage(poly, clean_pts, rule_params)
            self.assertEqual(res.violations, ())
            self.assertFalse(res.coverage_check_failed)
            return clean_pts, res, []

        with patch(
            "src.modules.placement.service.place_detectors_for_coverage",
            side_effect=stub_clean,
        ):
            post_resp = self.client.post(f"/api/v1/drawings/{self.drawing_id}/place")

        self.assertEqual(post_resp.status_code, 200, post_resp.text)
        body = post_resp.json()
        self.assertEqual(body["placement_status"], PLACEMENT_COMPLETE)
        self.assertEqual(body["device_count"], 1)
        self.assertEqual(body["skipped"], [])
        self.assertEqual(body["placements"][0]["status"], PLACED)
        self.assertEqual(body["placements"][0]["violations"], [])
        self.assertEqual(body["placements"][0]["rejected_candidate_count"], 0)

        persisted_detectors = [
            d
            for d in self.devices_table.rows
            if d.get("type") in ("smoke_detector", "heat_detector")
        ]
        self.assertEqual(len(persisted_detectors), 1)
        self.assertAlmostEqual(persisted_detectors[0]["x"], 3.0)
        self.assertAlmostEqual(persisted_detectors[0]["y"], 3.0)

        dxf_inserts = _parse_dxf_inserts_by_layer(self.bucket.files[self.result_path])
        self.assertTrue(self._has_point(dxf_inserts.get(LAYER_NAME, []), (3.0, 3.0)))

        get_resp = self.client.get(f"/api/v1/drawings/{self.drawing_id}")
        self.assertEqual(get_resp.status_code, 200, get_resp.text)
        reloaded = get_resp.json()
        self.assertEqual(reloaded["placementReport"]["placement_status"], "complete")
        reloaded_detectors = [
            d
            for d in reloaded["devices"]
            if d["type"] in ("smoke_detector", "heat_detector")
        ]
        self.assertEqual(len(reloaded_detectors), 1)
        self.assertEqual(reloaded["rooms"][0]["rule_status"], "verified")

    def test_mixed_clean_and_rejected_rooms_isolate_rejection(self) -> None:
        clean_room = self._add_room("Clean Room", 0, 0, 6, 6)
        rejected_room = self._add_room("Rejected Room", 10, 0, 16, 6)
        # Existing manual FACP must stay preserved across /place.
        self.devices.append(
            {
                "id": str(uuid4()),
                "drawing_id": self.drawing_id,
                "room_id": clean_room["id"],
                "rule_id": None,
                "type": "facp",
                "layer": FACP_LAYER_NAME,
                "x": 1.0,
                "y": 1.0,
            }
        )

        clean_pt = (3.0, 3.0)
        rejected_pts = [(11.5, 3.0), (14.5, 3.0)]

        def stub_mixed(
            poly: Polygon, rule_params: ResolvedDetectorRule
        ) -> tuple[list[tuple[float, float]], CoverageResult, list[str]]:
            if poly.centroid.x < 8.0:
                res = evaluate_coverage(poly, [clean_pt], rule_params)
                return [clean_pt], res, []
            return (
                rejected_pts,
                _coverage_with_wall_violation(
                    poly,
                    rejected_pts,
                    rule_params,
                    max_wall_dist_measured=3.0,
                    limit_m=2.5,
                ),
                [],
            )

        with patch(
            "src.modules.placement.service.place_detectors_for_coverage",
            side_effect=stub_mixed,
        ):
            post_resp = self.client.post(f"/api/v1/drawings/{self.drawing_id}/place")

        self.assertEqual(post_resp.status_code, 200, post_resp.text)
        body = post_resp.json()
        self.assertEqual(body["placement_status"], PLACEMENT_PARTIAL)
        self.assertNotEqual(body["placement_status"], PLACEMENT_COMPLETE)
        self.assertEqual(body["device_count"], 1)

        by_room = {p["room_id"]: p for p in body["placements"]}
        self.assertEqual(by_room[clean_room["id"]]["status"], PLACED)
        self.assertEqual(by_room[clean_room["id"]]["device_count"], 1)
        self.assertEqual(by_room[rejected_room["id"]]["status"], NEEDS_REVIEW)
        self.assertEqual(by_room[rejected_room["id"]]["device_count"], 0)
        self.assertEqual(by_room[rejected_room["id"]]["rejected_candidate_count"], 2)
        self.assertEqual(
            by_room[rejected_room["id"]]["violations"][0]["code"], "max_wall_dist"
        )

        # Persisted devices: clean detector + sounders + preserved FACP, NO rejected.
        persisted_detectors = [
            d
            for d in self.devices_table.rows
            if d.get("type") in ("smoke_detector", "heat_detector")
        ]
        self.assertEqual(len(persisted_detectors), 1)
        self.assertEqual(persisted_detectors[0]["room_id"], clean_room["id"])
        self.assertTrue(any(d.get("type") == "facp" for d in self.devices_table.rows))
        self.assertTrue(
            any(d.get("type") == "sounder" for d in self.devices_table.rows)
        )

        # DXF includes clean detector & FACP, excludes rejected detector points.
        dxf_inserts = _parse_dxf_inserts_by_layer(self.bucket.files[self.result_path])
        sensors = dxf_inserts.get(LAYER_NAME, [])
        self.assertTrue(self._has_point(sensors, clean_pt))
        for pt in rejected_pts:
            self.assertFalse(self._has_point(sensors, pt))
        self.assertTrue(
            self._has_point(dxf_inserts.get(FACP_LAYER_NAME, []), (1.0, 1.0))
        )

        # Reload preserves partial summary, clean room verified, rejected needs_review.
        get_resp = self.client.get(f"/api/v1/drawings/{self.drawing_id}")
        self.assertEqual(get_resp.status_code, 200, get_resp.text)
        reloaded = get_resp.json()
        self.assertEqual(
            reloaded["placementReport"]["placement_status"], PLACEMENT_PARTIAL
        )
        rooms_by_id = {r["id"]: r for r in reloaded["rooms"]}
        self.assertEqual(rooms_by_id[clean_room["id"]]["rule_status"], "verified")
        self.assertEqual(rooms_by_id[rejected_room["id"]]["rule_status"], NEEDS_REVIEW)
        self.assertIn(
            "SMOKE_WALL_CLEARANCE", rooms_by_id[rejected_room["id"]]["rule_reason"]
        )

    def test_synthetic_incompatible_wall_limits_rejected_end_to_end(self) -> None:
        """Real engine counterexample: max_wall_distance_m (0.4) < min_wall (0.5).

        Does NOT modify public.rules seed data or stub place_detectors_for_coverage.
        """
        self.catalog = _make_catalog(
            max_wall_distance_m=0.4,
            min_wall_clearance_m=0.5,
            wall_rule_code="SYNTHETIC_WALL_0_4",
        )
        synthetic_wall_rule = next(
            r for r in self.catalog if r["rule_id"] == "SYNTHETIC_WALL_0_4"
        )
        self.rules_table.rows[:] = self.catalog
        room = self._add_room("Incompatible Room", 0, 0, 2, 2)

        # First confirm the REAL engine produces non-empty candidates alongside
        # a non-empty violation set (coverage_check_failed=False).
        params = ResolvedDetectorRule(
            db_id=str(self.smoke_grid_rule["id"]),
            rule_id="SMOKE_GRID_HEIGHT_3_5",
            device_type="smoke_detector",
            max_area_m2=80.0,
            max_spacing_m=9.0,
            max_wall_dist_m=0.4,
            min_wall_dist_m=0.5,
            document="Synthetic",
            clause="Test",
            rule_status="verified",
            verification_status="verified",
            wall_rule_db_id=str(synthetic_wall_rule["id"]),
            wall_rule_id="SYNTHETIC_WALL_0_4",
        )
        raw_pts, raw_cov, _warns = place_detectors_for_coverage(
            Polygon([(0, 0), (2, 0), (2, 2), (0, 2)]), params
        )
        self.assertGreater(len(raw_pts), 0)
        self.assertFalse(raw_cov.coverage_check_failed)
        self.assertTrue(any(v.code == "max_wall_dist" for v in raw_cov.violations))

        # Run full API endpoint flow with the REAL engine (no stub).
        post_resp = self.client.post(f"/api/v1/drawings/{self.drawing_id}/place")
        self.assertEqual(post_resp.status_code, 200, post_resp.text)
        body = post_resp.json()

        self.assertNotEqual(body["placement_status"], PLACEMENT_COMPLETE)
        self.assertEqual(body["placement_status"], PLACEMENT_INSUFFICIENT_DATA)
        self.assertEqual(body["device_count"], 0)

        (placement,) = body["placements"]
        self.assertEqual(placement["status"], NEEDS_REVIEW)
        self.assertNotEqual(placement["status"], PLACED)
        self.assertEqual(placement["device_count"], 0)
        self.assertEqual(placement["rejected_candidate_count"], len(raw_pts))
        wall_violations = [
            v for v in placement["violations"] if v["code"] == "max_wall_dist"
        ]
        self.assertEqual(len(wall_violations), 1)
        self.assertEqual(wall_violations[0]["rule_id"], synthetic_wall_rule["id"])
        self.assertEqual(wall_violations[0]["ruleCode"], "SYNTHETIC_WALL_0_4")
        self.assertEqual(wall_violations[0]["details"]["limitM"], 0.4)

        # No rejected detectors persisted in DB or exported in DXF.
        persisted_detectors = [
            d
            for d in self.devices_table.rows
            if d.get("type") in ("smoke_detector", "heat_detector")
        ]
        self.assertEqual(persisted_detectors, [])
        dxf_inserts = _parse_dxf_inserts_by_layer(self.bucket.files[self.result_path])
        self.assertEqual(dxf_inserts.get(LAYER_NAME, []), [])

        # Reload preserves rejection state and absence of accepted detector devices.
        get_resp = self.client.get(f"/api/v1/drawings/{self.drawing_id}")
        self.assertEqual(get_resp.status_code, 200, get_resp.text)
        reloaded = get_resp.json()
        self.assertEqual(
            reloaded["placementReport"]["placement_status"],
            PLACEMENT_INSUFFICIENT_DATA,
        )
        self.assertEqual(
            reloaded["placementReport"]["skipped"][0]["room_id"], room["id"]
        )
        self.assertEqual(
            reloaded["placementReport"]["skipped"][0]["status"], NEEDS_REVIEW
        )
        self.assertEqual(reloaded["rooms"][0]["rule_status"], NEEDS_REVIEW)
        self.assertEqual(
            [
                d
                for d in reloaded["devices"]
                if d["type"] in ("smoke_detector", "heat_detector")
            ],
            [],
        )

    def test_place_devices_from_rule_rejects_violations(self) -> None:
        rule = RuleRecord(
            id=str(self.smoke_grid_rule["id"]),
            threshold=9.0,
            status="verified",
            rule_id="SMOKE_GRID_HEIGHT_3_5",
            device_type="smoke_detector",
            value_kind="max_grid_spacing_m",
            max_protected_area_m2=80.0,
        )
        with self.assertRaises(ValueError) as ctx:
            place_devices_from_rule(
                [(0.0, 0.0), (2.0, 0.0), (2.0, 2.0), (0.0, 2.0)],
                rule,
                unit_scale_m=1.0,
                max_wall_distance_m=0.4,
                min_wall_clearance_m=0.5,
            )
        self.assertIn("перевірку покриття", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
