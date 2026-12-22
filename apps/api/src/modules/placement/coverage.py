"""Unified rule resolution and geometric coverage engine (BIM-77 + BIM-221).

Shared by BOTH auto-placement (``placement.service``) and the compliance
checker (``findings.service``) for point-type smoke and heat detectors so that
both modules evaluate the exact same rule parameters, line-of-sight visibility,
coverage radius, area-per-detector limit, minimum wall clearance, and spacing.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from shapely import make_valid
from shapely.geometry import (
    GeometryCollection,
    LineString,
    MultiPolygon,
    Point,
    Polygon,
)
from shapely.geometry.base import BaseGeometry
from shapely.ops import nearest_points, unary_union

# Fallback minimum wall clearance (m) used ONLY when neither a
# ``min_wall_clearance_m`` rule row nor ``conditions.min_wall_clearance_m`` is
# present in ``public.rules`` (DSTU EN 54-14:2021 / DBN V.2.5-56:2014).
DEFAULT_MIN_WALL_CLEARANCE_M = 0.5

# Coverage tolerance to ignore discretization micro-slivers from shapely
# ``Point.buffer(..., quad_segs=32)``.
COVERAGE_TOLERANCE_MIN_M2 = 0.05
COVERAGE_TOLERANCE_RATIO = 0.005
QUAD_SEGS = 32

# Room type values meaning "no room type assigned" (never fall back to OFFICE).
UNSET_ROOM_TYPE_CODES = frozenset({"", "unknown", "none", "untyped"})

_CONVEX_AREA_EPS = 1e-6
_GEOM_EPS = 1e-9
_DEDUPE_DIST_M = 0.1
_VISIBILITY_BUFFER_M = 1e-3

type Polygonal = Polygon | MultiPolygon


class GeometryCheckError(RuntimeError):
    """Raised when geometric coverage or LOS clipping cannot be verified."""


@dataclass(frozen=True)
class ResolvedDetectorRule:
    """Resolved rule parameters for point-type smoke/heat detector checks.

    All normative values come from ``public.rules`` rows. ``min_wall_dist_m``
    falls back to ``DEFAULT_MIN_WALL_CLEARANCE_M`` only if absent from the
    matched rule rows (explicitly tracked via ``min_wall_dist_source``).
    """

    db_id: str  # public.rules.id (UUID) -> devices.rule_id / Finding.ruleId
    rule_id: str  # public.rules.rule_id (text code) -> Finding.details["ruleCode"]
    device_type: str
    max_area_m2: float | None
    max_spacing_m: float
    max_wall_dist_m: float
    min_wall_dist_m: float
    document: str | None
    clause: str | None
    rule_status: str
    verification_status: str
    name: str = ""
    source_url: str | None = None
    wall_rule_db_id: str | None = None
    wall_rule_id: str | None = None
    wall_document: str | None = None
    wall_clause: str | None = None
    wall_rule_status: str | None = None
    clearance_rule_db_id: str | None = None
    clearance_rule_id: str | None = None
    clearance_document: str | None = None
    clearance_clause: str | None = None
    clearance_rule_status: str | None = None
    min_wall_dist_source: str = "default_config"

    @property
    def effective_coverage_radius_m(self) -> float:
        """Grid-based effective radius: ``R_eff = max_wall_dist_m * sqrt(2)``."""
        return float(self.max_wall_dist_m) * math.sqrt(2.0)

    @property
    def has_wall_rule(self) -> bool:
        """True when an explicit ``max_wall_distance_m`` rule limit applies."""
        return bool(self.wall_rule_db_id or self.wall_rule_id)


@dataclass(frozen=True)
class CoverageViolation:
    # "missing" | "area" | "coverage" | "spacing" | "min_wall_dist"
    # | "max_wall_dist" | "coverage_check_failed"
    code: str
    details: dict[str, Any] = field(default_factory=dict)
    device_index: int | None = None


@dataclass(frozen=True)
class CoverageResult:
    room_polygon: Polygonal
    detector_points: tuple[tuple[float, float], ...]
    effective_radius_m: float
    covered_geom: BaseGeometry
    uncovered_geom: BaseGeometry
    room_area_m2: float
    covered_area_m2: float
    uncovered_area_m2: float
    coverage_ratio: float
    coverage_complete: bool
    area_per_detector_m2: float | None
    max_area_m2: float | None
    min_wall_dists_m: tuple[float, ...]
    max_spacing_measured_m: float
    spacing_checked: bool
    farthest_uncovered_point: tuple[float, float] | None
    max_uncovered_distance_m: float
    violations: tuple[CoverageViolation, ...]
    safe_zone_empty: bool
    max_wall_segment_distance_m: float = 0.0
    coverage_check_failed: bool = False
    error: str | None = None


def normalize_room_type(room_type: str | None) -> str:
    """Normalize room type string (strip + casefold)."""
    if room_type is None:
        return ""
    if not isinstance(room_type, str):
        return str(room_type).strip().casefold()
    return room_type.strip().casefold()


def is_room_type_unset(room_type: str | None) -> bool:
    """Return True if ``room_type`` is empty, None, 'none', 'untyped', or 'unknown'."""
    normalized = normalize_room_type(room_type)
    return not normalized or normalized in UNSET_ROOM_TYPE_CODES


def _extract_polygonal(geom: BaseGeometry) -> Polygonal | None:
    if geom.is_empty:
        return None
    if isinstance(geom, Polygon):
        return geom if geom.area > _GEOM_EPS else None
    if isinstance(geom, MultiPolygon):
        polys = [p for p in geom.geoms if isinstance(p, Polygon) and p.area > _GEOM_EPS]
        if not polys:
            return None
        return polys[0] if len(polys) == 1 else MultiPolygon(polys)
    if isinstance(geom, GeometryCollection):
        polys = []
        for item in geom.geoms:
            extracted = _extract_polygonal(item)
            if isinstance(extracted, Polygon):
                polys.append(extracted)
            elif isinstance(extracted, MultiPolygon):
                polys.extend(extracted.geoms)
        if not polys:
            return None
        return polys[0] if len(polys) == 1 else MultiPolygon(polys)
    return None


def normalize_polygon(
    geom_or_coords: BaseGeometry | Sequence[tuple[float, float]],
) -> Polygonal | None:
    """Return a valid Polygon/MultiPolygon, repairing invalid input geometry."""
    try:
        if isinstance(geom_or_coords, BaseGeometry):
            geom = geom_or_coords
        else:
            if len(geom_or_coords) < 3:
                return None
            geom = Polygon(geom_or_coords)
        if not geom.is_valid:
            repaired = make_valid(geom)
            extracted = _extract_polygonal(repaired)
            if extracted is None:
                extracted = _extract_polygonal(geom.buffer(0))
            return extracted
        return _extract_polygonal(geom)
    except Exception:  # noqa: BLE001 — malformed geometry must not crash placement/audit
        return None


def _iter_polygons(geom: BaseGeometry) -> list[Polygon]:
    extracted = _extract_polygonal(geom)
    if extracted is None:
        return []
    if isinstance(extracted, Polygon):
        return [extracted]
    return list(extracted.geoms)


def _is_convex(poly: Polygon) -> bool:
    if poly.interiors:
        return False
    hull_area = poly.convex_hull.area
    return poly.area >= hull_area - _CONVEX_AREA_EPS


def _ring_shadow_wedges(
    origin: tuple[float, float],
    coords: Sequence[tuple[float, ...]],
    far: float,
    *,
    is_hole: bool,
) -> list[Polygon]:
    """Compute shadow wedges cast by boundary segments away from ``origin``.

    For an exterior ring, a segment blocks space behind it relative to an
    interior observer when it faces away or lies behind the ray span. Rather
    than relying on ring orientation (CW vs CCW), we cast a wedge behind every
    non-degenerate segment that does not contain ``origin``. Because we subtract
    the wedges from ``disk ∩ room_polygon``, only shadows that actually enter
    the room beyond a re-entrant corner or hole remove coverage.
    """
    ox, oy = origin
    wedges: list[Polygon] = []
    # Deduplicate closing vertex when iterating segments.
    pts = [(float(c[0]), float(c[1])) for c in coords]
    for a, b in zip(pts, pts[1:], strict=False):
        ax, ay = a
        bx, by = b
        seg_dx = bx - ax
        seg_dy = by - ay
        seg_len = math.hypot(seg_dx, seg_dy)
        if seg_len < 1e-7:
            continue

        # Skip segments on which the observer lies directly (prevents self-shadow).
        va_x, va_y = ax - ox, ay - oy
        vb_x, vb_y = bx - ox, by - oy
        da = math.hypot(va_x, va_y)
        db = math.hypot(vb_x, vb_y)
        if da < 1e-7 or db < 1e-7:
            continue

        cross = va_x * vb_y - va_y * vb_x
        if abs(cross) < 1e-9 * da * db:
            # Collinear with origin: only skip/ignore degenerate ray.
            continue

        # Distance from origin to segment line; skip if point lies on segment.
        proj_t = (-(va_x * seg_dx + va_y * seg_dy)) / (seg_len * seg_len)
        if -1e-7 <= proj_t <= 1.0 + 1e-7:
            closest_x = ax + proj_t * seg_dx
            closest_y = ay + proj_t * seg_dy
            if math.hypot(closest_x - ox, closest_y - oy) < 1e-6:
                continue

        # Only segments whose closest point is strictly inside the circle could
        # cast a shadow inside ``R_eff``; caller handles far bound via ``far``.
        dir_a = (va_x / da, va_y / da)
        dir_b = (vb_x / db, vb_y / db)
        far_a = (ax + dir_a[0] * far, ay + dir_a[1] * far)
        far_b = (bx + dir_b[0] * far, by + dir_b[1] * far)

        # Build the quadrilateral behind segment a--b extending to ``far``.
        # Slight inward offset along the ray prevents numerical sliver gaps
        # along the wall face itself while never shadowing the front side.
        _ = is_hole
        try:
            wedge = Polygon([a, b, far_b, far_a])
            if not wedge.is_valid:
                wedge = make_valid(wedge)
            poly_wedge = _extract_polygonal(wedge)
            if poly_wedge is not None:
                if isinstance(poly_wedge, Polygon):
                    wedges.append(poly_wedge)
                else:
                    wedges.extend(poly_wedge.geoms)
        except Exception:  # noqa: BLE001
            continue
    return wedges


def visible_zone(
    room_polygon: Polygonal,
    point: tuple[float, float],
    radius_m: float,
) -> BaseGeometry:
    """Compute the line-of-sight visible coverage polygon for one detector.

    - Fast path: if ``room_polygon`` is a single convex polygon without holes,
      returns ``Point(point).buffer(radius_m, quad_segs=QUAD_SEGS) ∩ room_polygon``.
    - Non-convex / holed path: subtracts shadow wedges cast by exterior boundary
      segments and interior hole rings out to ``far > diag + radius_m``.
    """
    if radius_m <= 0:
        return Polygon()
    pt = Point(point)
    try:
        disk = pt.buffer(radius_m, quad_segs=QUAD_SEGS).intersection(room_polygon)
    except Exception:  # noqa: BLE001
        try:
            disk = pt.buffer(radius_m, quad_segs=QUAD_SEGS).intersection(
                room_polygon.buffer(0)
            )
        except Exception as exc:  # noqa: BLE001
            raise GeometryCheckError(
                "Не вдалося обчислити зону покриття сповіщувача"
            ) from exc
    if disk.is_empty:
        return Polygon()

    if isinstance(room_polygon, Polygon) and _is_convex(room_polygon):
        return disk

    min_x, min_y, max_x, max_y = room_polygon.bounds
    diag = math.hypot(max_x - min_x, max_y - min_y)
    far = diag + radius_m + 10.0

    # Restrict shadow-casting segments to those close enough to affect ``disk``.
    all_wedges: list[Polygon] = []
    search_disk = pt.buffer(radius_m + 1e-4)
    for poly in _iter_polygons(room_polygon):
        rings: list[tuple[Sequence[tuple[float, ...]], bool]] = [
            (list(poly.exterior.coords), False),
            *((list(interior.coords), True) for interior in poly.interiors),
        ]
        for coords, is_hole in rings:
            # Skip rings entirely outside the detector's effective radius.
            try:
                ring_line = LineString(coords)
                if not ring_line.intersects(search_disk):
                    continue
            except Exception:  # noqa: BLE001
                pass
            all_wedges.extend(_ring_shadow_wedges(point, coords, far, is_hole=is_hole))

    if not all_wedges:
        return disk

    try:
        shadows = unary_union(all_wedges)
        vis = disk.difference(shadows)
        if not vis.is_valid:
            vis = make_valid(vis)
    except Exception:  # noqa: BLE001
        try:
            shadows = unary_union([w.buffer(0) for w in all_wedges])
            vis = disk.buffer(0).difference(shadows)
            if not vis.is_valid:
                vis = make_valid(vis)
        except Exception as exc:  # noqa: BLE001
            raise GeometryCheckError(
                "Не вдалося виконати обрізання прямої видимості (LOS)"
            ) from exc

    extracted = _extract_polygonal(vis)
    return extracted if extracted is not None else Polygon()


def _line_of_sight_clear(
    room_polygon: Polygonal,
    a: tuple[float, float],
    b: tuple[float, float],
) -> bool:
    """Return True if the straight segment from ``a`` to ``b`` stays inside room."""
    if math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-9:
        return True
    seg = LineString([a, b])
    try:
        return bool(room_polygon.buffer(_VISIBILITY_BUFFER_M).covers(seg))
    except Exception:  # noqa: BLE001
        return False


def _distance_to_boundary(poly: Polygonal, point: tuple[float, float]) -> float:
    pt = Point(point)
    min_dist = math.inf
    for part in _iter_polygons(poly):
        d = float(part.exterior.distance(pt))
        if d < min_dist:
            min_dist = d
        for interior in part.interiors:
            di = float(interior.distance(pt))
            if di < min_dist:
                min_dist = di
    return min_dist if math.isfinite(min_dist) else 0.0


def _max_inscribed_clearance(poly: Polygonal) -> float:
    """Approximate maximum distance from walls achievable inside ``poly``."""
    best = 0.0
    for part in _iter_polygons(poly):
        min_x, min_y, max_x, max_y = part.bounds
        width = max_x - min_x
        height = max_y - min_y
        if width <= 0 or height <= 0:
            continue
        rep = part.representative_point()
        best = max(best, _distance_to_boundary(poly, (rep.x, rep.y)))
        steps = 12
        for ix in range(steps):
            for iy in range(steps):
                cx = min_x + (ix + 0.5) * width / steps
                cy = min_y + (iy + 0.5) * height / steps
                if part.covers(Point(cx, cy)):
                    best = max(best, _distance_to_boundary(poly, (cx, cy)))
    return best


def _sample_points_in_geom(geom: BaseGeometry) -> list[tuple[float, float]]:
    """Sample boundary vertices, subdivided edge midpoints, rep points, and grid."""
    samples: list[tuple[float, float]] = []
    for part in _iter_polygons(geom):
        rep = part.representative_point()
        samples.append((float(rep.x), float(rep.y)))
        rings = [list(part.exterior.coords), *(list(h.coords) for h in part.interiors)]
        for coords in rings:
            for a, b in zip(coords, coords[1:], strict=False):
                samples.append((float(a[0]), float(a[1])))
                seg_len = math.hypot(b[0] - a[0], b[1] - a[1])
                parts = max(2, min(16, int(math.ceil(seg_len / 1.0))))
                for k in range(1, parts):
                    t = k / parts
                    samples.append(
                        (
                            float(a[0] + t * (b[0] - a[0])),
                            float(a[1] + t * (b[1] - a[1])),
                        )
                    )
        min_x, min_y, max_x, max_y = part.bounds
        w = max_x - min_x
        h = max_y - min_y
        if w > 0 and h > 0:
            nx = max(6, min(20, int(math.ceil(w / 1.0))))
            ny = max(6, min(20, int(math.ceil(h / 1.0))))
            for ix in range(nx):
                for iy in range(ny):
                    cx = min_x + (ix + 0.5) * w / nx
                    cy = min_y + (iy + 0.5) * h / ny
                    if part.covers(Point(cx, cy)):
                        samples.append((float(cx), float(cy)))
    return samples


def _farthest_uncovered_point(
    room_polygon: Polygonal,
    uncovered_geom: BaseGeometry,
    detectors: Sequence[tuple[float, float]],
    *,
    tol_m2: float,
) -> tuple[tuple[float, float] | None, float]:
    """Return ``(point, distance)`` in ``uncovered_geom`` farthest from detectors.

    If a point is blocked by a re-entrant corner (no line of sight to any
    detector), its effective distance is treated as ``inf`` for prioritization
    so hidden wings/alcoves are always targeted first, while reported distance
    uses the true Euclidean distance to the nearest detector.
    """
    parts = [
        p for p in _iter_polygons(uncovered_geom) if p.area > max(1e-6, tol_m2 * 0.1)
    ]
    if not parts:
        # Fall back to all non-empty polygons if slivers remain above threshold.
        parts = _iter_polygons(uncovered_geom)
    if not parts:
        return None, 0.0

    best_point: tuple[float, float] | None = None
    best_rank: tuple[int, float] = (-1, -1.0)
    max_euclid_dist = 0.0

    for part in parts:
        samples = _sample_points_in_geom(part)
        if not samples:
            rep = part.representative_point()
            samples = [(float(rep.x), float(rep.y))]
        for s in samples:
            if not detectors:
                return s, math.inf
            euclid = min(math.hypot(s[0] - d[0], s[1] - d[1]) for d in detectors)
            if euclid > max_euclid_dist:
                max_euclid_dist = euclid
            has_los = any(_line_of_sight_clear(room_polygon, s, d) for d in detectors)
            rank = (0 if has_los else 1, euclid)
            if rank > best_rank:
                best_rank = rank
                best_point = s

    return best_point, max_euclid_dist


def _visible_mst_max_edge(
    room_polygon: Polygonal,
    points: Sequence[tuple[float, float]],
) -> float:
    """Maximum MST edge across line-of-sight visible detector pairs.

    In non-convex rooms (e.g. L-shapes), two detectors separated by a re-entrant
    wall corner should not be flagged for a false spacing violation across the
    solid corner. Therefore:
    - Edges with unobstructed line-of-sight inside ``room_polygon`` are preferred
      when building the MST within each visible component.
    - If all detectors are connected via visible edges, returns the max MST edge.
    - If a wing forms a separate visible component (no straight line of sight to
      another wing), each component's intra-wing MST edge is checked so false
      cross-corner edges are avoided.
    """
    count = len(points)
    if count < 2:
        return 0.0

    visible_edges: list[tuple[float, int, int]] = []
    for i in range(count):
        for j in range(i + 1, count):
            if _line_of_sight_clear(room_polygon, points[i], points[j]):
                dist = math.hypot(
                    points[i][0] - points[j][0], points[i][1] - points[j][1]
                )
                visible_edges.append((dist, i, j))
    visible_edges.sort()

    parent = list(range(count))

    def find(node: int) -> int:
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    max_edge = 0.0
    for dist, i, j in visible_edges:
        ra, rb = find(i), find(j)
        if ra != rb:
            parent[ra] = rb
            if dist > max_edge:
                max_edge = dist
    return max_edge


def _safe_zone_for_room(
    room_polygon: Polygonal,
    min_wall_dist_m: float,
) -> tuple[Polygonal, bool]:
    """Compute inward-buffered safe zone, preserving MultiPolygon components.

    Returns ``(safe_zone, is_fallback_empty)``.
    """
    if min_wall_dist_m <= 0:
        return room_polygon, False
    try:
        buffered = room_polygon.buffer(-min_wall_dist_m)
    except Exception:  # noqa: BLE001
        return room_polygon, True
    safe = normalize_polygon(buffered)
    if safe is None or safe.is_empty:
        return room_polygon, True
    return safe, False


def _coverage_tolerance(room_area_m2: float) -> float:
    return max(COVERAGE_TOLERANCE_MIN_M2, room_area_m2 * COVERAGE_TOLERANCE_RATIO)


def _max_wall_segment_distance(
    poly: Polygonal,
    points: Sequence[tuple[float, float]],
) -> float:
    """Maximum distance from any non-trivial exterior wall segment to a detector."""
    if not points:
        return math.inf
    det_shapely = [Point(p) for p in points]
    max_wall_dist = 0.0
    for part in _iter_polygons(poly):
        coords = list(part.exterior.coords)
        for a, b in zip(coords, coords[1:], strict=False):
            if math.hypot(b[0] - a[0], b[1] - a[1]) < 0.1:
                continue
            segment = LineString([a, b])
            nearest = min(float(segment.distance(det)) for det in det_shapely)
            if nearest > max_wall_dist:
                max_wall_dist = nearest
    return max_wall_dist


def _farthest_vertex_info(
    poly: Polygonal,
    detectors: Sequence[tuple[float, float]],
    r_eff: float,
) -> tuple[tuple[float, float] | None, float, float]:
    """Return ``(vertex, nearest_visible_dist, worst_excess_over_r_eff)``."""
    if not detectors:
        return None, math.inf, math.inf
    worst_pt: tuple[float, float] | None = None
    worst_dist = 0.0
    worst_excess = 0.0
    for part in _iter_polygons(poly):
        for vx, vy in list(part.exterior.coords)[:-1]:
            vis_dists = [
                math.hypot(vx - dx, vy - dy)
                for dx, dy in detectors
                if _line_of_sight_clear(poly, (vx, vy), (dx, dy))
            ]
            nearest = min(vis_dists) if vis_dists else math.inf
            excess = nearest - r_eff
            if excess > worst_excess:
                worst_excess = excess
                worst_dist = nearest
                worst_pt = (float(vx), float(vy))
    return worst_pt, worst_dist, worst_excess


def _max_corner_miss_m(
    poly: Polygonal,
    detectors: Sequence[tuple[float, float]],
    r_eff: float,
) -> float:
    """Maximum distance beyond ``r_eff`` for any polygon vertex (LOS-aware).

    Circle discretization with ``quad_segs=32`` has radial sagitta error
    ``<= 0.00031 * R_eff`` (~2 mm at R_eff=6.36 m). Checking polygon vertices
    ensures genuine slight corner misses (e.g. 10x8 m room where a single
    centered detector falls 3.9 cm short of all four corners) are caught even
    when the sliver area is below the area tolerance.
    """
    _, _, worst_excess = _farthest_vertex_info(poly, detectors, r_eff)
    return worst_excess


def evaluate_coverage(
    room_polygon: BaseGeometry | Sequence[tuple[float, float]],
    detector_points: Sequence[tuple[float, float]],
    rule_params: ResolvedDetectorRule,
    *,
    tolerance_min_m2: float = COVERAGE_TOLERANCE_MIN_M2,
    tolerance_ratio: float = COVERAGE_TOLERANCE_RATIO,
    strict_corners: bool = True,
    corner_tol_m: float = 0.015,
) -> CoverageResult:
    """Evaluate detector coverage, area, wall clearance, and spacing (pure).

    Uses ``R_eff = max_wall_dist_m * sqrt(2)`` with line-of-sight clipping for
    non-convex and holed polygons.
    """
    poly = normalize_polygon(room_polygon)
    if poly is None:
        raise ValueError("Invalid or empty room polygon")

    pts = tuple((float(p[0]), float(p[1])) for p in detector_points)
    room_area_m2 = float(poly.area)
    r_eff = rule_params.effective_coverage_radius_m
    tol_m2 = max(tolerance_min_m2, room_area_m2 * tolerance_ratio)

    safe_zone, safe_zone_empty = _safe_zone_for_room(poly, rule_params.min_wall_dist_m)

    if not pts:
        rep = poly.representative_point()
        return CoverageResult(
            room_polygon=poly,
            detector_points=(),
            effective_radius_m=r_eff,
            covered_geom=Polygon(),
            uncovered_geom=poly,
            room_area_m2=room_area_m2,
            covered_area_m2=0.0,
            uncovered_area_m2=room_area_m2,
            coverage_ratio=0.0,
            coverage_complete=False,
            area_per_detector_m2=None,
            max_area_m2=rule_params.max_area_m2,
            min_wall_dists_m=(),
            max_spacing_measured_m=0.0,
            spacing_checked=False,
            farthest_uncovered_point=(float(rep.x), float(rep.y)),
            max_uncovered_distance_m=math.inf,
            violations=(
                CoverageViolation(
                    code="missing",
                    details={
                        "ruleCode": rule_params.rule_id,
                        "deviceCount": 0,
                    },
                ),
            ),
            safe_zone_empty=safe_zone_empty,
        )

    try:
        vis_zones = [visible_zone(poly, p, r_eff) for p in pts]
        non_empty_zones = [z for z in vis_zones if not z.is_empty]
        if non_empty_zones:
            covered_raw = unary_union(non_empty_zones)
            if not covered_raw.is_valid:
                covered_raw = make_valid(covered_raw)
            covered_geom = _extract_polygonal(covered_raw) or Polygon()
        else:
            covered_geom = Polygon()

        uncovered_raw = poly.difference(covered_geom)
        if not uncovered_raw.is_valid:
            uncovered_raw = make_valid(uncovered_raw)
        uncovered_geom = _extract_polygonal(uncovered_raw) or Polygon()
    except Exception as exc:  # noqa: BLE001
        error_msg = (
            str(exc)
            if isinstance(exc, GeometryCheckError)
            else "Не вдалося обчислити геометрію покриття приміщення"
        )
        return CoverageResult(
            room_polygon=poly,
            detector_points=pts,
            effective_radius_m=r_eff,
            covered_geom=Polygon(),
            uncovered_geom=poly,
            room_area_m2=room_area_m2,
            covered_area_m2=0.0,
            uncovered_area_m2=room_area_m2,
            coverage_ratio=0.0,
            coverage_complete=False,
            area_per_detector_m2=room_area_m2 / len(pts),
            max_area_m2=rule_params.max_area_m2,
            min_wall_dists_m=tuple(_distance_to_boundary(poly, p) for p in pts),
            max_spacing_measured_m=0.0,
            spacing_checked=False,
            farthest_uncovered_point=None,
            max_uncovered_distance_m=math.inf,
            violations=(
                CoverageViolation(
                    code="coverage_check_failed",
                    details={
                        "ruleCode": rule_params.rule_id,
                        "error": error_msg,
                    },
                ),
            ),
            safe_zone_empty=safe_zone_empty,
            max_wall_segment_distance_m=_max_wall_segment_distance(poly, pts),
            coverage_check_failed=True,
            error=error_msg,
        )

    uncovered_area_m2 = 0.0 if uncovered_geom.is_empty else float(uncovered_geom.area)
    covered_area_m2 = max(0.0, room_area_m2 - uncovered_area_m2)
    coverage_ratio = (
        1.0 if room_area_m2 <= 0 else min(1.0, max(0.0, covered_area_m2 / room_area_m2))
    )
    coverage_complete = uncovered_area_m2 <= tol_m2
    corner_pt: tuple[float, float] | None = None
    corner_dist = 0.0
    if strict_corners and coverage_complete:
        # Reject genuine corner misses (e.g. 10x8 m single detector = 3.9 cm short)
        # while ignoring ~2 mm discretization sagitta from quad_segs=32.
        corner_pt, corner_dist, corner_excess = _farthest_vertex_info(poly, pts, r_eff)
        if corner_excess > corner_tol_m:
            coverage_complete = False

    violations: list[CoverageViolation] = []

    area_per_detector = room_area_m2 / len(pts)
    if rule_params.max_area_m2 is not None and rule_params.max_area_m2 > 0:
        if area_per_detector > rule_params.max_area_m2 + 1e-6:
            violations.append(
                CoverageViolation(
                    code="area",
                    details={
                        "ruleCode": rule_params.rule_id,
                        "areaPerDeviceM2": round(area_per_detector, 2),
                        "maxProtectedAreaM2": rule_params.max_area_m2,
                    },
                )
            )

    farthest_pt: tuple[float, float] | None = None
    max_uncov_dist = 0.0
    if not coverage_complete:
        farthest_pt, max_uncov_dist = _farthest_uncovered_point(
            poly, uncovered_geom, pts, tol_m2=tol_m2
        )
        if corner_dist > max_uncov_dist or (
            farthest_pt is None and corner_pt is not None
        ):
            max_uncov_dist = corner_dist
            if farthest_pt is None:
                farthest_pt = corner_pt
        violations.append(
            CoverageViolation(
                code="coverage",
                details={
                    "ruleCode": rule_params.rule_id,
                    "maxUncoveredDistanceM": round(max_uncov_dist, 3)
                    if math.isfinite(max_uncov_dist)
                    else None,
                    "effectiveCoverageRadiusM": round(r_eff, 3),
                    "uncoveredAreaM2": round(uncovered_area_m2, 3),
                    "coverageRatio": round(coverage_ratio, 4),
                },
            )
        )

    spacing_checked = len(pts) >= 2
    max_spacing_measured = 0.0
    if spacing_checked:
        max_spacing_measured = _visible_mst_max_edge(poly, pts)
        if max_spacing_measured > rule_params.max_spacing_m + 1e-4:
            violations.append(
                CoverageViolation(
                    code="spacing",
                    details={
                        "ruleCode": rule_params.rule_id,
                        "measuredSpacingM": round(max_spacing_measured, 3),
                        "maxGridSpacingM": rule_params.max_spacing_m,
                    },
                )
            )

    # Enforce max_wall_distance_m independently of disk coverage whenever an
    # explicit wall_rule applies; otherwise enforce the spacing/2 fallback only
    # when coverage is incomplete.
    max_wall_seg_dist = _max_wall_segment_distance(poly, pts)
    if rule_params.has_wall_rule or not coverage_complete:
        if max_wall_seg_dist > rule_params.max_wall_dist_m + 1e-4:
            violations.append(
                CoverageViolation(
                    code="max_wall_dist",
                    details={
                        "ruleCode": rule_params.wall_rule_id or rule_params.rule_id,
                        "maxWallDistanceM": round(max_wall_seg_dist, 3),
                        "limitM": rule_params.max_wall_dist_m,
                    },
                )
            )

    min_wall_dists = tuple(_distance_to_boundary(poly, p) for p in pts)
    can_enforce_clearance = (
        rule_params.min_wall_dist_m > 0
        and _max_inscribed_clearance(poly) >= rule_params.min_wall_dist_m
    )
    if can_enforce_clearance:
        for idx, dist in enumerate(min_wall_dists):
            if dist < rule_params.min_wall_dist_m - 1e-4:
                violations.append(
                    CoverageViolation(
                        code="min_wall_dist",
                        device_index=idx,
                        details={
                            "ruleCode": (
                                rule_params.clearance_rule_id or rule_params.rule_id
                            ),
                            "wallClearanceM": round(dist, 3),
                            "minWallClearanceM": rule_params.min_wall_dist_m,
                        },
                    )
                )

    del safe_zone
    return CoverageResult(
        room_polygon=poly,
        detector_points=pts,
        effective_radius_m=r_eff,
        covered_geom=covered_geom,
        uncovered_geom=uncovered_geom,
        room_area_m2=room_area_m2,
        covered_area_m2=covered_area_m2,
        uncovered_area_m2=uncovered_area_m2,
        coverage_ratio=coverage_ratio,
        coverage_complete=coverage_complete,
        area_per_detector_m2=area_per_detector,
        max_area_m2=rule_params.max_area_m2,
        min_wall_dists_m=min_wall_dists,
        max_spacing_measured_m=max_spacing_measured,
        spacing_checked=spacing_checked,
        farthest_uncovered_point=farthest_pt,
        max_uncovered_distance_m=max_uncov_dist,
        violations=tuple(violations),
        safe_zone_empty=safe_zone_empty,
        max_wall_segment_distance_m=max_wall_seg_dist,
        coverage_check_failed=False,
        error=None,
    )


def _oriented_frame(poly: Polygonal) -> tuple[float, float, float, float, float]:
    """Return ``(cx, cy, angle_deg, length_L, width_W)`` from MRR with ``L >= W``."""
    mrr = poly.minimum_rotated_rectangle
    if not isinstance(mrr, Polygon):
        min_x, min_y, max_x, max_y = poly.bounds
        w = max_x - min_x
        h = max_y - min_y
        if w >= h:
            return (min_x + max_x) / 2.0, (min_y + max_y) / 2.0, 0.0, w, h
        return (min_x + max_x) / 2.0, (min_y + max_y) / 2.0, 90.0, h, w

    coords = list(mrr.exterior.coords)
    cx, cy = float(mrr.centroid.x), float(mrr.centroid.y)
    e0 = (coords[1][0] - coords[0][0], coords[1][1] - coords[0][1])
    e1 = (coords[2][0] - coords[1][0], coords[2][1] - coords[1][1])
    len0 = math.hypot(*e0)
    len1 = math.hypot(*e1)
    if len0 >= len1:
        angle_rad = math.atan2(e0[1], e0[0])
        length_l, width_w = len0, len1
    else:
        angle_rad = math.atan2(e1[1], e1[0])
        length_l, width_w = len1, len0
    return cx, cy, math.degrees(angle_rad), length_l, width_w


def _effective_grid_cap(
    poly: Polygonal,
    rule_params: ResolvedDetectorRule,
    n_min: int,
) -> int:
    """Upper bound on ``nx * ny`` tried in Phase 1 symmetric grid search."""
    _, _, _, length_l, width_w = _oriented_frame(poly)
    step = min(
        rule_params.max_spacing_m,
        2.0 * rule_params.max_wall_dist_m,
    )
    if step <= 0:
        return max(n_min + 4, 6)
    est_nx = max(1, math.ceil(length_l / step))
    est_ny = max(1, math.ceil(width_w / step))
    est_total = est_nx * est_ny
    # Allow enough headroom to try one step denser along both axes (e.g. when
    # a non-convex room or interior hole drops grid points from est_nx * est_ny).
    headroom = max(est_total + 4, (est_nx + 1) * (est_ny + 1))
    return min(max(n_min + 4, headroom, 12), 200)


def _symmetric_grid_candidates(
    poly: Polygonal,
    safe_zone: Polygonal,
    *,
    n_min: int,
    max_total: int,
    max_axis: int | None = None,
) -> list[list[tuple[float, float]]]:
    """Generate oriented symmetric grid point sets ordered by ascending ``nx*ny``."""
    cx, cy, angle_deg, length_l, width_w = _oriented_frame(poly)
    if length_l <= 0 or width_w <= 0:
        return []

    pairs: list[tuple[int, int, int, int]] = []
    upper = max(n_min, max_total)
    axis_cap = min(upper, max_axis) if max_axis is not None else min(upper, 30)
    for nx in range(1, axis_cap + 1):
        for ny in range(1, axis_cap + 1):
            total = nx * ny
            if total < n_min or total > upper:
                continue
            # Prefer balanced cell aspect ratios and placing more along major axis.
            cell_l = length_l / nx
            cell_w = width_w / ny
            aspect_penalty = int(round(abs(cell_l - cell_w) * 100))
            major_pref = 0 if nx >= ny else 1
            pairs.append((total, major_pref, aspect_penalty, nx * 10000 + ny))
    pairs.sort()

    candidates: list[list[tuple[float, float]]] = []
    rad = math.radians(angle_deg)
    cos_a = math.cos(rad)
    sin_a = math.sin(rad)

    for _, _, _, encoded in pairs:
        nx = encoded // 10000
        ny = encoded % 10000
        pts: list[tuple[float, float]] = []
        for i in range(nx):
            lx = -length_l / 2.0 + (i + 0.5) * length_l / nx
            for j in range(ny):
                ly = -width_w / 2.0 + (j + 0.5) * width_w / ny
                wx = cx + lx * cos_a - ly * sin_a
                wy = cy + lx * sin_a + ly * cos_a
                if safe_zone.covers(Point(wx, wy)):
                    pts.append((float(wx), float(wy)))
        if pts:
            candidates.append(pts)
    return candidates


def _is_too_close(
    point: tuple[float, float],
    existing: Sequence[tuple[float, float]],
    min_dist: float = _DEDUPE_DIST_M,
) -> bool:
    return any(
        math.hypot(point[0] - e[0], point[1] - e[1]) < min_dist for e in existing
    )


def _best_placement_for_target(
    room_polygon: Polygonal,
    safe_zone: Polygonal,
    target: tuple[float, float],
    existing: Sequence[tuple[float, float]],
    rule_params: ResolvedDetectorRule,
    uncovered_geom: BaseGeometry,
) -> tuple[float, float] | None:
    """Choose a point in ``safe_zone`` covering ``target`` with max new area."""
    r_eff = rule_params.effective_coverage_radius_m
    target_pt = Point(target)

    raw_candidates: list[tuple[float, float]] = []
    if safe_zone.covers(target_pt):
        raw_candidates.append(target)

    # Nearest point in safe zone to the target corner / uncovered point.
    for part in _iter_polygons(safe_zone):
        np_geom = nearest_points(part, target_pt)[0]
        raw_candidates.append((float(np_geom.x), float(np_geom.y)))
        rep = part.representative_point()
        raw_candidates.append((float(rep.x), float(rep.y)))

    # Pull inward from target toward the safe zone centroid / representative point
    # so the placed detector covers both the far corner and adjacent room interior.
    base_np = nearest_points(safe_zone, target_pt)[0]
    bx, by = float(base_np.x), float(base_np.y)
    ref_part = min(_iter_polygons(safe_zone), key=lambda p: p.distance(target_pt))
    ref_rep = ref_part.representative_point()
    dx, dy = float(ref_rep.x) - bx, float(ref_rep.y) - by
    dist_in = math.hypot(dx, dy)
    if dist_in > 1e-6:
        ux, uy = dx / dist_in, dy / dist_in
        for step in (0.5, 1.0, 1.5, 2.0, 3.0, min(dist_in, r_eff * 0.7)):
            cand = (bx + ux * step, by + uy * step)
            if safe_zone.covers(Point(cand)):
                raw_candidates.append(cand)

    # Also test a few radial samples around the target inside safe_zone.
    sample_radius = min(r_eff * 0.6, max(1.0, rule_params.max_spacing_m * 0.35))
    for k in range(8):
        ang = k * (math.pi / 4.0)
        cand = (
            bx + math.cos(ang) * sample_radius,
            by + math.sin(ang) * sample_radius,
        )
        if safe_zone.covers(Point(cand)):
            raw_candidates.append(cand)

    # Deduplicate and filter points too close to existing detectors.
    unique_cands: list[tuple[float, float]] = []
    for c in raw_candidates:
        if not safe_zone.covers(Point(c)):
            continue
        if _is_too_close(c, existing):
            continue
        if _is_too_close(c, unique_cands, min_dist=0.15):
            continue
        unique_cands.append(c)

    if not unique_cands:
        # Fallback: exact nearest point even if close (caller still guards < 0.1 m).
        fb = (bx, by)
        if safe_zone.covers(Point(fb)) and not _is_too_close(fb, existing):
            return fb
        return None

    best_cand: tuple[float, float] | None = None
    best_score: tuple[int, float, float] = (-1, -1.0, -math.inf)

    # Keep candidate scoring fast on complex polygons.
    for c in unique_cands:
        vis = visible_zone(room_polygon, c, r_eff)
        if vis.is_empty:
            continue
        covers_target = (
            1
            if _line_of_sight_clear(room_polygon, c, target)
            and math.hypot(c[0] - target[0], c[1] - target[1]) <= r_eff + 1e-4
            else 0
        )
        try:
            newly_covered = float(uncovered_geom.intersection(vis).area)
        except Exception:  # noqa: BLE001
            newly_covered = 0.0
        clearance = _distance_to_boundary(room_polygon, c)
        # Prefer covering target, then maximizing newly covered area, then
        # staying well clear of walls.
        score = (covers_target, round(newly_covered, 4), clearance)
        if score > best_score:
            best_score = score
            best_cand = c

    return best_cand if best_cand is not None else unique_cands[0]


def _farthest_point_in_safe_zone(
    safe_zone: Polygonal,
    existing: Sequence[tuple[float, float]],
) -> tuple[float, float] | None:
    samples = _sample_points_in_geom(safe_zone)
    if not samples:
        return None
    if not existing:
        # Start at representative point of the largest safe_zone component.
        largest = max(_iter_polygons(safe_zone), key=lambda p: p.area)
        rep = largest.representative_point()
        return (float(rep.x), float(rep.y))

    best: tuple[float, float] | None = None
    best_dist = -1.0
    for s in samples:
        if _is_too_close(s, existing):
            continue
        nearest = min(math.hypot(s[0] - e[0], s[1] - e[1]) for e in existing)
        if nearest > best_dist:
            best_dist = nearest
            best = s
    return best


def _prune_redundant(
    room_polygon: Polygonal,
    points: list[tuple[float, float]],
    rule_params: ResolvedDetectorRule,
    *,
    n_min: int,
    tol_min_m2: float,
    tol_ratio: float,
    strict_corners: bool = True,
) -> list[tuple[float, float]]:
    """Remove any detector whose removal keeps ``len >= n_min`` and 0 violations."""
    pts = list(points)
    if len(pts) <= n_min:
        return pts

    idx = len(pts) - 1
    while idx >= 0 and len(pts) > n_min:
        trial = pts[:idx] + pts[idx + 1 :]
        res = evaluate_coverage(
            room_polygon,
            trial,
            rule_params,
            tolerance_min_m2=tol_min_m2,
            tolerance_ratio=tol_ratio,
            strict_corners=strict_corners,
        )
        if not res.violations:
            pts = trial
        idx -= 1
    return pts


def place_detectors_for_coverage(
    room_polygon: BaseGeometry | Sequence[tuple[float, float]],
    rule_params: ResolvedDetectorRule,
    *,
    tolerance_min_m2: float = COVERAGE_TOLERANCE_MIN_M2,
    tolerance_ratio: float = COVERAGE_TOLERANCE_RATIO,
) -> tuple[list[tuple[float, float]], CoverageResult, list[str]]:
    """Place the minimum clean set of point detectors for full room coverage.

    Phases:
      1. Symmetric oriented grid along the room's minimum rotated rectangle.
      2. Greedy expansion for complex / non-convex rooms using line-of-sight
         ``evaluate_coverage`` and farthest uncovered point selection.
      3. Redundant-detector pruning while preserving ``len >= n_min`` and clean
         coverage.
      4. Final self-verification with ``evaluate_coverage``.
    """
    poly = normalize_polygon(room_polygon)
    if poly is None:
        raise ValueError("Invalid or empty room polygon")

    room_area_m2 = float(poly.area)
    warnings: list[str] = []

    if rule_params.max_area_m2 is not None and rule_params.max_area_m2 > 0:
        n_min = max(1, math.ceil(room_area_m2 / rule_params.max_area_m2 - 1e-9))
    else:
        n_min = 1

    safe_zone, safe_zone_empty = _safe_zone_for_room(poly, rule_params.min_wall_dist_m)
    if safe_zone_empty:
        warnings.append(
            f"Ширина приміщення замала для мінімального відступу від стіни "
            f"{rule_params.min_wall_dist_m:g} м: використано резервне розміщення"
        )

    # Use slightly tighter tolerance during placement so the checker passes cleanly.
    place_tol_min = tolerance_min_m2 * 0.5
    place_tol_ratio = tolerance_ratio * 0.5

    # Phase 1: symmetric oriented grid.
    grid_cap = _effective_grid_cap(poly, rule_params, n_min)
    best_partial: list[tuple[float, float]] = []
    best_partial_uncov = math.inf

    for candidate in _symmetric_grid_candidates(
        poly, safe_zone, n_min=n_min, max_total=grid_cap
    ):
        if len(candidate) < n_min:
            # Partial grid inside non-convex polygon may still seed Phase 2.
            res = evaluate_coverage(
                poly,
                candidate,
                rule_params,
                tolerance_min_m2=place_tol_min,
                tolerance_ratio=place_tol_ratio,
            )
            if (
                not res.coverage_check_failed
                and res.uncovered_area_m2 < best_partial_uncov
            ):
                best_partial_uncov = res.uncovered_area_m2
                best_partial = candidate
            continue

        res = evaluate_coverage(
            poly,
            candidate,
            rule_params,
            tolerance_min_m2=place_tol_min,
            tolerance_ratio=place_tol_ratio,
        )
        if res.coverage_check_failed:
            continue
        if not res.violations:
            pruned = _prune_redundant(
                poly,
                candidate,
                rule_params,
                n_min=n_min,
                tol_min_m2=place_tol_min,
                tol_ratio=place_tol_ratio,
            )
            if len(pruned) < len(candidate):
                final_res = evaluate_coverage(
                    poly,
                    pruned,
                    rule_params,
                    tolerance_min_m2=tolerance_min_m2,
                    tolerance_ratio=tolerance_ratio,
                )
                return pruned, final_res, warnings
            return candidate, res, warnings

        # Track the best partial candidate for non-convex seeding.
        non_cov = [v for v in res.violations if v.code != "coverage"]
        if not non_cov and res.uncovered_area_m2 < best_partial_uncov:
            best_partial_uncov = res.uncovered_area_m2
            best_partial = candidate

    # Phase 2: greedy expansion for non-convex / irregular shapes.
    max_detectors = max(20, n_min * 4)
    if best_partial:
        detectors = list(best_partial)
    elif safe_zone_empty:
        largest = max(_iter_polygons(poly), key=lambda p: p.area)
        rep = largest.representative_point()
        detectors = [(float(rep.x), float(rep.y))]
    else:
        largest = max(_iter_polygons(safe_zone), key=lambda p: p.area)
        rep = largest.representative_point()
        detectors = [(float(rep.x), float(rep.y))]

    tol_m2 = max(place_tol_min, room_area_m2 * place_tol_ratio)
    while len(detectors) < max_detectors:
        res = evaluate_coverage(
            poly,
            detectors,
            rule_params,
            tolerance_min_m2=place_tol_min,
            tolerance_ratio=place_tol_ratio,
        )
        if res.coverage_check_failed or res.coverage_complete:
            break
        target_pt = res.farthest_uncovered_point
        if target_pt is None:
            break
        next_pt = _best_placement_for_target(
            poly, safe_zone, target_pt, detectors, rule_params, res.uncovered_geom
        )
        if next_pt is None or _is_too_close(next_pt, detectors):
            # Try adding the raw farthest point inside safe zone as a safety valve.
            alt_pt = _farthest_point_in_safe_zone(safe_zone, detectors)
            if alt_pt is None or _is_too_close(alt_pt, detectors):
                break
            next_pt = alt_pt
        detectors.append(next_pt)

        # Stop if a very tiny sliver remains and cannot be improved meaningfully.
        after = evaluate_coverage(
            poly,
            detectors,
            rule_params,
            tolerance_min_m2=place_tol_min,
            tolerance_ratio=place_tol_ratio,
        )
        if after.coverage_check_failed:
            break
        if after.coverage_complete and after.uncovered_area_m2 <= tol_m2:
            break
        if after.uncovered_area_m2 >= res.uncovered_area_m2 - 1e-4:
            # No progress — avoid spinning up to max_detectors.
            break

    # Ensure area-based minimum count is respected.
    while len(detectors) < n_min:
        alt = _farthest_point_in_safe_zone(safe_zone, detectors)
        if alt is None or _is_too_close(alt, detectors):
            break
        detectors.append(alt)

    # Phase 3: prune redundant detectors.
    detectors = _prune_redundant(
        poly,
        detectors,
        rule_params,
        n_min=n_min,
        tol_min_m2=tolerance_min_m2,
        tol_ratio=tolerance_ratio,
    )

    # Phase 4: final self-verification using the exact same acceptance policy
    # as the compliance checker.
    final_res = evaluate_coverage(
        poly,
        detectors,
        rule_params,
        tolerance_min_m2=tolerance_min_m2,
        tolerance_ratio=tolerance_ratio,
    )
    return detectors, final_res, warnings


def scale_polygon_to_meters(poly: Polygonal, unit_scale_m: float) -> Polygonal:
    """Scale a polygon from drawing units to meters."""
    if abs(unit_scale_m - 1.0) < 1e-12:
        return poly
    from shapely.affinity import scale

    return scale(poly, xfact=unit_scale_m, yfact=unit_scale_m, origin=(0.0, 0.0))


__all__ = [
    "COVERAGE_TOLERANCE_MIN_M2",
    "COVERAGE_TOLERANCE_RATIO",
    "DEFAULT_MIN_WALL_CLEARANCE_M",
    "UNSET_ROOM_TYPE_CODES",
    "CoverageResult",
    "CoverageViolation",
    "GeometryCheckError",
    "ResolvedDetectorRule",
    "evaluate_coverage",
    "is_room_type_unset",
    "normalize_polygon",
    "normalize_room_type",
    "place_detectors_for_coverage",
    "scale_polygon_to_meters",
    "visible_zone",
]
