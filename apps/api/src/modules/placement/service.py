from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union

from src.modules.placement.coverage import (
    DEFAULT_MIN_WALL_CLEARANCE_M,
    CoverageViolation,
    ResolvedDetectorRule,
    is_room_type_unset,
    normalize_polygon,
    normalize_room_type,
    place_detectors_for_coverage,
    scale_polygon_to_meters,
)

# Статуси результату розміщення для приміщення або зони (BIM-73).
PLACED = "placed"
NEEDS_REVIEW = "needs_review"
INSUFFICIENT_DATA = "insufficient_data"

REASON_NO_HEIGHT = "Не введено висоту"
REASON_NO_PLACEMENT_RULE = "Немає правила розміщення для цього типу приладу"
# BIM-221: приміщення без визначеного типу не розміщуємо за загальним правилом —
# норми залежать від призначення приміщення, тож інженер має задати тип.
REASON_ROOM_TYPE_UNKNOWN = (
    "Недостатньо даних: тип приміщення не визначено — задайте тип приміщення"
)
REASON_BAD_OUTLINE = "Некоректний контур"

# BIM-221: типи детекторів, серед яких тип приладу обирається за типом приміщення.
DETECTOR_DEVICE_TYPES: tuple[str, ...] = ("smoke_detector", "heat_detector")
REASON_PLACEMENT_FAILED = (
    "Не вдалося розмістити прилади: контур некоректний або сітка надто щільна"
)
REASON_ZONE_OUTSIDE_ROOM = (
    "Зона виходить за межі приміщення (контур приміщення змінено): "
    "змініть контур зони або видаліть її"
)

# Що саме розміщується: усе приміщення, його зона або частина приміщення,
# яку не покрито жодною зоною (див. build_placement_targets).
SCOPE_ROOM = "room"
SCOPE_ZONE = "zone"
SCOPE_REMAINDER = "remainder"

# Підсумок розміщення для клієнта (див. summarize_outcomes).
PLACEMENT_COMPLETE = "complete"
PLACEMENT_PARTIAL = "partial"
PLACEMENT_INSUFFICIENT_DATA = "insufficient_data"

# Частина площі приміщення, яку можна не покривати зонами (похибка накреслення).
UNCOVERED_TOLERANCE_RATIO = 0.01

# Допуск виходу контуру зони за контур приміщення — частка більшого розміру
# приміщення (відхилення прив'язки до країв при ручному накресленні). Той самий
# допуск використовується при створенні зони (rooms/zones.py) і при розміщенні.
ZONE_INSIDE_TOLERANCE_RATIO = 0.001

# Для цих видів значень «суворіше» означає «більше» (мінімальні вимоги).
# Для решти (максимальні крок/площа/відстань) суворіше — менше значення.
_STRICTER_IS_LARGER = frozenset({"min_sound_level_dba", "min_wall_clearance_m"})

# ── BIM-283: повнопокривне розміщення ────────────────────────────────────────
# Запас на крок осі: відстані роблять трохи МЕНШИМИ за норму (Олег: менше можна,
# більше — ніколи), і це перекриває похибку багатокутникового наближення кола у
# shapely .buffer (вписаний 32-кутник, апофема ≈ 0.995·r), яким перевірка покриття
# BIM-77 рахує покрите. Тож сітка свідомо трохи щільніша за точний дотик у кутах.
_COVERAGE_SAFETY = 0.99
# Межа кількості проходів догляду за покриттям/стінами (нерівні контури).
_MAX_COVERAGE_FILL_STEPS = 600
# Допуск непокритої площі при доборі — половина допуску перевірки BIM-77
# (COVERAGE_TOLERANCE_*), щоб після розміщення перевірка проходила із запасом.
_FILL_TOL_RATIO = 0.0025
_FILL_TOL_MIN_M2 = 0.025


def _parse_float(value: object) -> float:
    if isinstance(value, (int, float, str)):
        return float(value)
    raise ValueError("Expected a numeric value")


def _parse_optional_float(value: object) -> float | None:
    if value is None:
        return None
    return _parse_float(value)


def _protected_area_m2(row: Mapping[str, object]) -> float | None:
    """Максимальна площа захисту одним сповіщувачем з ``rules.conditions``."""
    conditions = row.get("conditions")
    if not isinstance(conditions, Mapping):
        return None
    try:
        area = _parse_optional_float(conditions.get("max_protected_area_m2"))
    except (TypeError, ValueError):
        return None
    return area if area is not None and area > 0 else None


@dataclass
class RuleRecord:
    # UUID public.rules.id; також використовується як devices.rule_id.
    id: str
    threshold: float
    status: str = "needs_review"
    rule_id: str = ""
    name: str = ""
    device_type: str = ""
    value_kind: str = "max_grid_spacing_m"
    document: str | None = None
    clause: str | None = None
    source_url: str | None = None
    # Площа захисту одним сповіщувачем, м² (rules.conditions.max_protected_area_m2).
    max_protected_area_m2: float | None = None


@dataclass
class DevicePlacement:
    x: float
    y: float
    rule_id: str


def select_rule_for_room(
    rules: Sequence[Mapping[str, object]],
    *,
    device_type: str,
    room_type: str | None,
    room_height_m: float | None,
    value_kind: str = "max_grid_spacing_m",
) -> RuleRecord | None:
    """Select the most specific applicable rule from Supabase rows."""
    normalized_room_type = normalize_room_type(room_type)
    candidates: list[tuple[tuple[int, int, float], RuleRecord]] = []

    for row in rules:
        if str(row.get("device_type") or "") != device_type:
            continue
        if str(row.get("value_kind") or "") != value_kind:
            continue

        raw_room_types = row.get("room_types") or []
        if not isinstance(raw_room_types, (list, tuple)):
            continue

        room_types = [str(item).strip() for item in raw_room_types if str(item).strip()]

        if room_types and (
            not normalized_room_type
            or normalized_room_type not in {item.casefold() for item in room_types}
        ):
            continue

        try:
            value = _parse_float(row.get("value"))
            min_height = _parse_optional_float(row.get("min_height_m"))
            max_height = _parse_optional_float(row.get("max_height_m"))
        except (TypeError, ValueError):
            continue

        if value <= 0:
            continue

        # Якщо правило має обмеження висоти, але висота невідома,
        # це правило не вважається відповідним.
        if min_height is not None or max_height is not None:
            if room_height_m is None:
                continue
            if min_height is not None and room_height_m < min_height:
                continue
            if max_height is not None and room_height_m > max_height:
                continue

        database_id = str(row.get("id") or "")
        if not database_id:
            continue

        rule = RuleRecord(
            id=database_id,
            threshold=value,
            status=str(row.get("verification_status") or "needs_review"),
            rule_id=str(row.get("rule_id") or database_id),
            name=str(row.get("name") or ""),
            device_type=device_type,
            value_kind=value_kind,
            document=(
                str(row["document"]) if row.get("document") is not None else None
            ),
            clause=(str(row["clause"]) if row.get("clause") is not None else None),
            source_url=(
                str(row["source_url"]) if row.get("source_url") is not None else None
            ),
            max_protected_area_m2=_protected_area_m2(row),
        )

        has_height_bounds = min_height is not None or max_height is not None
        strictness = value if value_kind in _STRICTER_IS_LARGER else -value

        # Порядок вибору:
        # 1) правила для конкретних типів приміщень;
        # 2) правила з обмеженням за висотою (конкретніші за загальні);
        # 3) суворіше значення. Межі діапазонів включно, тому на стику (напр.
        #    рівно 3,5 або 6,0 м) підходять два правила одразу — беремо суворіше,
        #    щоб не завищити крок сітки.
        specificity = (int(bool(room_types)), int(has_height_bounds), strictness)
        candidates.append((specificity, rule))

    if not candidates:
        return None

    candidates.sort(key=lambda candidate: candidate[0], reverse=True)
    return candidates[0][1]


def effective_grid_step_m(rule: RuleRecord) -> float:
    """Крок сітки, при якому виконуються і крок, і площа захисту з правила.

    У квадратній сітці один сповіщувач охоплює крок² м², тому крок не може
    перевищувати sqrt(площа захисту). Напр. 9,0 м і 80 м² → 8,94 м.
    """
    step = float(rule.threshold)
    area = rule.max_protected_area_m2
    if area is not None and area > 0:
        step = min(step, math.sqrt(area))
    return step


def _meter_to_unit_scale(
    polygon: Polygon, axis_spacing_m: float, unit_scale_m: float | None
) -> float:
    """Скільки одиниць креслення припадає на один метр.

    Відомий масштаб (``drawings.unit_scale_m`` — метрів на одиницю) переводить
    точно. Без масштабу — стара евристика: спершу припускаємо метри, а якщо сітка
    виходить надто щільною (контур, імовірно, у міліметрах) — вважаємо міліметри
    (1 м = 1000 одиниць). Якщо й тоді занадто щільно — помилка (запобіжник).
    """
    min_x, min_y, max_x, max_y = polygon.bounds
    width = max_x - min_x
    height = max_y - min_y

    def too_dense(units_per_m: float) -> bool:
        spacing = axis_spacing_m * units_per_m
        if spacing <= 0:
            return True
        return (width / spacing) * (height / spacing) > 5000

    if unit_scale_m is not None:
        if unit_scale_m <= 0:
            raise ValueError("unit_scale_m must be > 0")
        units_per_m = 1.0 / unit_scale_m
        if too_dense(units_per_m):
            raise ValueError(
                f"Grid too dense. Rule value {axis_spacing_m} is too small "
                "for room dimensions."
            )
        return units_per_m

    if not too_dense(1.0):
        return 1.0
    if not too_dense(1000.0):
        return 1000.0
    raise ValueError(
        f"Grid too dense. Rule value {axis_spacing_m} is too small for room dimensions."
    )


def _even_grid_inside(polygon: Polygon, spacing: float) -> list[tuple[float, float]]:
    """Рівномірна сітка точок усередині полігона з кроком ``spacing``.

    Приладів по осі — ceil(довжина / крок), розставлені рівномірно (перший і
    останній на півкроку від країв), тож крок між сусідами й відстань до стіни не
    перевищують норму. Для неправильної форми лишаються лише точки в самому
    полігоні — решту (краї, виступи) добирають ``_fill_area_coverage`` і
    ``_fill_wall_coverage``.
    """
    min_x, min_y, max_x, max_y = polygon.bounds
    width = max_x - min_x
    height = max_y - min_y
    n_x = max(1, math.ceil(width / spacing)) if width > 0 else 1
    n_y = max(1, math.ceil(height / spacing)) if height > 0 else 1
    points: list[tuple[float, float]] = []
    for i in range(n_x):
        x = min_x + width * (2 * i + 1) / (2 * n_x)
        for j in range(n_y):
            y = min_y + height * (2 * j + 1) / (2 * n_y)
            if polygon.covers(Point(x, y)):
                points.append((x, y))
    return points


def _fill_area_coverage(
    polygon: Polygon,
    points: list[tuple[float, float]],
    r_cov: float,
    tol: float,
) -> list[tuple[float, float]]:
    """Додати прилади, доки вся площа не покрита дисками радіуса ``r_cov``.

    Покрите й непокрите рахуються тими самими shapely-операціями (``buffer`` +
    ``difference``), що й перевірка покриття BIM-77, тож після розміщення вона не
    дає «неповне покриття». У кожному проході прилад ставиться у представницьку
    точку найбільшого непокритого острівця (гарантовано всередині полігона);
    острівці менші за допуск ігноруються.
    """
    for _ in range(_MAX_COVERAGE_FILL_STEPS):
        covered = unary_union([Point(px, py).buffer(r_cov) for px, py in points])
        uncovered = polygon.difference(covered)
        if uncovered.is_empty or uncovered.area <= tol:
            break
        parts = getattr(uncovered, "geoms", None)
        geoms = list(parts) if parts is not None else [uncovered]
        added = False
        for geom in geoms:
            if geom.is_empty or geom.area <= tol:
                continue
            rep = geom.representative_point()
            if polygon.covers(rep):
                points.append((rep.x, rep.y))
                added = True
        if not added:
            break
    return points


def _inward_point(
    polygon: Polygon, a: tuple[float, float], b: tuple[float, float], wall: float
) -> tuple[float, float] | None:
    """Точка всередині полігона біля середини стіни ``a``–``b``, не далі ``wall``.

    Рухаємось від середини сегмента перпендикуляром усередину. Відстань приладу до
    сегмента тоді ≤ ``0.8·wall`` < ``wall``, тож перевірка відстані до стіни BIM-77
    проходить. Для тонких/неопуклих ділянок глибина зменшується, доки точка не
    опиниться всередині.
    """
    mx, my = (a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0
    dx, dy = b[0] - a[0], b[1] - a[1]
    length = math.hypot(dx, dy)
    if length == 0:
        return None
    nx, ny = -dy / length, dx / length
    depth = wall * 0.8
    while depth > wall * 1e-3:
        for sign in (1.0, -1.0):
            cand = Point(mx + sign * nx * depth, my + sign * ny * depth)
            if polygon.covers(cand):
                return (float(cand.x), float(cand.y))
        depth *= 0.5
    return None


def _fill_wall_coverage(
    polygon: Polygon, points: list[tuple[float, float]], wall: float
) -> list[tuple[float, float]]:
    """Додати прилад біля кожної стіни, від якої всі прилади далі за ``wall``.

    Відстань рахується від самого СЕГМЕНТА стіни до приладу (closest approach) —
    так само, як ``_max_wall_segment_distance`` у перевірці BIM-77, — тож на
    сегмент досить одного приладу поблизу, і зайвих приладів у кутах не виникає.
    """
    if wall <= 0:
        return points
    coords = list(polygon.exterior.coords)
    for a, b in zip(coords, coords[1:], strict=False):
        if math.hypot(b[0] - a[0], b[1] - a[1]) < 0.1:
            continue
        segment = LineString([a, b])
        nearest = min(segment.distance(Point(px, py)) for px, py in points)
        if nearest <= wall:
            continue
        extra = _inward_point(polygon, a, b, wall)
        if extra is not None:
            points.append(extra)
    return points


def coverage_axis_spacing_m(
    rule: RuleRecord, max_wall_distance_m: float | None = None
) -> float:
    """Крок рівномірної сітки (у метрах) для повного покриття за правилом.

    Спільне джерело для розміщення (``place_devices_from_rule``) і для оцінки
    «надлишку приладів» у перевірці BIM-77: обидва мають рахувати, скільки
    приладів потребує коректне повне покриття, щоб таке покриття не позначалося
    хибно як надлишок. Крок = мінімум із кроку покриття та подвоєної відстані до
    стіни, із запасом ``_COVERAGE_SAFETY``.
    """
    grid_spacing_m = float(rule.threshold)
    step_m = effective_grid_step_m(rule)
    if max_wall_distance_m is not None and max_wall_distance_m > 0:
        wall_m = float(max_wall_distance_m)
    else:
        wall_m = grid_spacing_m / 2.0
    return _COVERAGE_SAFETY * min(step_m, 2.0 * wall_m)


def resolve_min_wall_clearance(
    rules: Sequence[Mapping[str, object]],
    *,
    device_type: str,
    room_type: str | None,
    height_m: float | None,
    wall_rule: RuleRecord | None,
    grid_rule: RuleRecord,
) -> tuple[float, RuleRecord, str]:
    """Resolve ``min_wall_clearance_m`` from rules, conditions, or fallback config.

    Returns ``(value_m, source_rule_record, source_tag)``.
    Source precedence:
      1. dedicated ``min_wall_clearance_m`` row in ``public.rules``;
      2. ``conditions.min_wall_clearance_m`` on the matched wall/grid rule row;
      3. ``DEFAULT_MIN_WALL_CLEARANCE_M`` (0.5 m) when absent from ``public.rules``.
    """
    clearance_rule = select_rule_for_room(
        rules,
        device_type=device_type,
        room_type=room_type,
        room_height_m=height_m,
        value_kind="min_wall_clearance_m",
    )
    if clearance_rule is not None:
        return clearance_rule.threshold, clearance_rule, "rule_row"

    for candidate in (wall_rule, grid_rule):
        if candidate is None:
            continue
        for row in rules:
            if str(row.get("id") or "") != candidate.id:
                continue
            conditions = row.get("conditions")
            if isinstance(conditions, Mapping):
                raw_min = _parse_optional_float(conditions.get("min_wall_clearance_m"))
                if raw_min is not None and raw_min > 0:
                    return raw_min, candidate, "rule_conditions"

    return DEFAULT_MIN_WALL_CLEARANCE_M, wall_rule or grid_rule, "default_config"


def build_resolved_detector_rule(
    rules: Sequence[Mapping[str, object]],
    *,
    grid_rule: RuleRecord,
    wall_rule: RuleRecord | None,
    room_type: str | None,
    height_m: float | None,
) -> ResolvedDetectorRule:
    """Build a unified ``ResolvedDetectorRule`` shared by placement & checker."""
    max_spacing_m = float(grid_rule.threshold)
    if wall_rule is not None and wall_rule.threshold > 0:
        max_wall_dist_m = float(wall_rule.threshold)
    else:
        # Derive from spacing when no dedicated max_wall_distance_m rule exists.
        max_wall_dist_m = max_spacing_m / 2.0

    min_wall_dist_m, clearance_ref, min_source = resolve_min_wall_clearance(
        rules,
        device_type=grid_rule.device_type,
        room_type=room_type,
        height_m=height_m,
        wall_rule=wall_rule,
        grid_rule=grid_rule,
    )
    return ResolvedDetectorRule(
        db_id=grid_rule.id,
        rule_id=grid_rule.rule_id,
        device_type=grid_rule.device_type,
        max_area_m2=grid_rule.max_protected_area_m2,
        max_spacing_m=max_spacing_m,
        max_wall_dist_m=max_wall_dist_m,
        min_wall_dist_m=min_wall_dist_m,
        document=grid_rule.document,
        clause=grid_rule.clause,
        rule_status=grid_rule.status,
        verification_status=grid_rule.status,
        name=grid_rule.name,
        source_url=grid_rule.source_url,
        wall_rule_db_id=wall_rule.id if wall_rule is not None else None,
        wall_rule_id=wall_rule.rule_id if wall_rule is not None else None,
        wall_document=wall_rule.document if wall_rule is not None else None,
        wall_clause=wall_rule.clause if wall_rule is not None else None,
        wall_rule_status=wall_rule.status if wall_rule is not None else None,
        clearance_rule_db_id=clearance_ref.id,
        clearance_rule_id=clearance_ref.rule_id,
        clearance_document=clearance_ref.document,
        clearance_clause=clearance_ref.clause,
        clearance_rule_status=clearance_ref.status,
        min_wall_dist_source=min_source,
    )


def _violation_rule_refs(
    violation: CoverageViolation, rule_params: ResolvedDetectorRule
) -> tuple[str, str]:
    """Return ``(rule_db_id, rule_code)`` matching the violation's rule."""
    code_from_details = violation.details.get("ruleCode")
    if violation.code == "max_wall_dist":
        db_id = rule_params.wall_rule_db_id or rule_params.db_id
        rule_code = (
            str(code_from_details)
            if code_from_details
            else (rule_params.wall_rule_id or rule_params.rule_id)
        )
        return db_id, rule_code
    if violation.code == "min_wall_dist":
        db_id = rule_params.clearance_rule_db_id or rule_params.db_id
        rule_code = (
            str(code_from_details)
            if code_from_details
            else (rule_params.clearance_rule_id or rule_params.rule_id)
        )
        return db_id, rule_code
    db_id = rule_params.db_id
    rule_code = str(code_from_details) if code_from_details else rule_params.rule_id
    return db_id, rule_code


def _format_violation_message(violation: CoverageViolation, rule_code: str) -> str:
    """Human-readable Ukrainian message with actual vs required values."""
    d = violation.details
    code = violation.code
    if code == "max_wall_dist":
        actual = d.get("maxWallDistanceM")
        limit = d.get("limitM")
        if actual is not None and limit is not None:
            return (
                f"Перевищено максимальну відстань від стіни: "
                f"{actual} м > {limit} м ({rule_code})"
            )
        return f"Перевищено максимальну відстань від стіни ({rule_code})"
    if code == "min_wall_dist":
        actual = d.get("wallClearanceM")
        limit = d.get("minWallClearanceM")
        if actual is not None and limit is not None:
            return (
                f"Порушено мінімальний відступ від стіни: "
                f"{actual} м < {limit} м ({rule_code})"
            )
        return f"Порушено мінімальний відступ від стіни ({rule_code})"
    if code == "spacing":
        actual = d.get("measuredSpacingM")
        limit = d.get("maxGridSpacingM")
        if actual is not None and limit is not None:
            return (
                f"Перевищено максимальний крок між сповіщувачами: "
                f"{actual} м > {limit} м ({rule_code})"
            )
        return f"Перевищено максимальний крок між сповіщувачами ({rule_code})"
    if code == "area":
        actual = d.get("areaPerDeviceM2")
        limit = d.get("maxProtectedAreaM2")
        if actual is not None and limit is not None:
            return (
                f"Перевищено площу захисту на один сповіщувач: "
                f"{actual} м² > {limit} м² ({rule_code})"
            )
        return f"Перевищено площу захисту на один сповіщувач ({rule_code})"
    if code == "coverage":
        uncov = d.get("uncoveredAreaM2")
        ratio = d.get("coverageRatio")
        max_dist = d.get("maxUncoveredDistanceM")
        r_eff = d.get("effectiveCoverageRadiusM")
        parts: list[str] = []
        if uncov is not None:
            parts.append(f"непокрито {uncov} м²")
        if ratio is not None:
            parts.append(f"покриття {round(float(ratio) * 100, 1)} %")
        if max_dist is not None and r_eff is not None:
            parts.append(f"макс. відстань {max_dist} м > {r_eff} м")
        detail = f" ({', '.join(parts)})" if parts else ""
        return f"Неповне покриття приміщення{detail} [{rule_code}]"
    if code == "missing":
        return f"Немає розміщених сповіщувачів ({rule_code})"
    if code == "coverage_check_failed":
        err = d.get("error")
        return (
            f"{err} ({rule_code})"
            if err
            else f"Не вдалося перевірити покриття приміщення ({rule_code})"
        )
    return f"Порушення правила {code} ({rule_code})"


def _serialize_coverage_violations(
    violations: Sequence[CoverageViolation],
    rule_params: ResolvedDetectorRule,
) -> list[dict[str, Any]]:
    serialized: list[dict[str, Any]] = []
    for violation in violations:
        rule_db_id, rule_code = _violation_rule_refs(violation, rule_params)
        item: dict[str, Any] = {
            "code": violation.code,
            "message": _format_violation_message(violation, rule_code),
            "rule_id": rule_db_id,
            "ruleCode": rule_code,
            "details": dict(violation.details),
        }
        if violation.device_index is not None:
            item["device_index"] = violation.device_index
        serialized.append(item)
    return serialized


def place_devices_from_rule(
    room_coords: list[tuple[float, float]],
    rule: RuleRecord,
    unit_scale_m: float | None = None,
    *,
    max_wall_distance_m: float | None = None,
    min_wall_clearance_m: float | None = None,
    rule_params: ResolvedDetectorRule | None = None,
) -> list[DevicePlacement]:
    """Розставити прилади так, щоб покрити ВСЮ площу приміщення (BIM-283).

    Для точкових димових/теплових сповіщувачів (``smoke_detector``,
    ``heat_detector``, або загальний виклик без ``device_type``) використовує
    єдиний рушій ``place_detectors_for_coverage`` (орієнтована симетрична сітка
    за ``minimum_rotated_rectangle`` → жадібне розширення з line-of-sight →
    відсіювання зайвих приладів → самоперевірка через ``evaluate_coverage``).
    Для оповіщувачів (``sounder``) поведінка лишається незмінною.
    """
    if rule.value_kind != "max_grid_spacing_m":
        raise ValueError(
            "This placement algorithm accepts only max_grid_spacing_m rules"
        )

    polygon = Polygon(room_coords)
    if polygon.is_empty or not polygon.is_valid:
        raise ValueError("Invalid or empty room polygon")

    grid_spacing_m = float(rule.threshold)
    step_m = effective_grid_step_m(rule)
    if grid_spacing_m <= 0 or step_m <= 0:
        raise ValueError("Rule value must be > 0")

    if max_wall_distance_m is not None and max_wall_distance_m > 0:
        wall_m = float(max_wall_distance_m)
    else:
        wall_m = grid_spacing_m / 2.0

    axis_spacing_m = coverage_axis_spacing_m(rule, max_wall_distance_m)
    units_per_m = _meter_to_unit_scale(polygon, axis_spacing_m, unit_scale_m)

    # Point-type smoke/heat detectors (and generic calls without sounder type)
    # use the unified coverage engine with LOS clipping and safe wall clearance.
    if rule.device_type in ("", "smoke_detector", "heat_detector"):
        effective_params = rule_params or ResolvedDetectorRule(
            db_id=rule.id,
            rule_id=rule.rule_id or rule.id,
            device_type=rule.device_type or "smoke_detector",
            max_area_m2=rule.max_protected_area_m2,
            max_spacing_m=grid_spacing_m,
            max_wall_dist_m=wall_m,
            min_wall_dist_m=(
                float(min_wall_clearance_m)
                if min_wall_clearance_m is not None
                else DEFAULT_MIN_WALL_CLEARANCE_M
            ),
            document=rule.document,
            clause=rule.clause,
            rule_status=rule.status,
            verification_status=rule.status,
            name=rule.name,
            source_url=rule.source_url,
            wall_rule_id=(
                rule.rule_id or rule.id
                if max_wall_distance_m is not None and max_wall_distance_m > 0
                else None
            ),
        )
        poly_m = normalize_polygon(scale_polygon_to_meters(polygon, 1.0 / units_per_m))
        if poly_m is None:
            raise ValueError("Invalid or empty room polygon")
        pts_m, cov, _warns = place_detectors_for_coverage(poly_m, effective_params)
        if cov.coverage_check_failed or cov.violations:
            if cov.coverage_check_failed:
                raise ValueError(cov.error or REASON_PLACEMENT_FAILED)
            serialized = _serialize_coverage_violations(
                cov.violations, effective_params
            )
            summary_msg = "; ".join(v["message"] for v in serialized)
            raise ValueError(
                f"Авторозміщення не пройшло перевірку покриття: {summary_msg}"
            )
        devices = [
            DevicePlacement(
                x=float(x * units_per_m),
                y=float(y * units_per_m),
                rule_id=rule.id,
            )
            for (x, y) in pts_m
            if polygon.buffer(1e-6 * units_per_m).covers(
                Point(x * units_per_m, y * units_per_m)
            )
        ]
        if not devices:
            rep = polygon.representative_point()
            if not polygon.covers(rep):
                raise ValueError("Unable to place fallback device inside room polygon")
            devices = [DevicePlacement(x=float(rep.x), y=float(rep.y), rule_id=rule.id)]
        return devices

    # Non-detector devices (e.g. sounders) keep their existing grid placement.
    r_cov_m = step_m * math.sqrt(2.0) / 2.0
    spacing = axis_spacing_m * units_per_m
    r_cov = r_cov_m * units_per_m
    wall = wall_m * units_per_m
    tol = max(_FILL_TOL_MIN_M2 * units_per_m**2, _FILL_TOL_RATIO * polygon.area)

    points = _even_grid_inside(polygon, spacing)
    if not points:
        rep = polygon.representative_point()
        if not polygon.covers(rep):
            raise ValueError("Unable to place fallback device inside room polygon")
        points = [(rep.x, rep.y)]

    points = _fill_area_coverage(polygon, points, r_cov, tol)
    points = _fill_wall_coverage(polygon, points, wall)

    devices = [
        DevicePlacement(x=float(x), y=float(y), rule_id=rule.id)
        for (x, y) in points
        if polygon.covers(Point(x, y))
    ]
    if not devices:
        rep = polygon.representative_point()
        if not polygon.covers(rep):
            raise ValueError("Unable to place fallback device inside room polygon")
        devices = [DevicePlacement(x=float(rep.x), y=float(rep.y), rule_id=rule.id)]
    return devices


generate_devices_for_polygon = place_devices_from_rule


# ── BIM-73: правило за висотою приміщення або зони ───────────────────────────


@dataclass
class RuleDecision:
    rule: RuleRecord | None
    reason: str | None = None


def resolve_rule_for_height(
    rules: Sequence[Mapping[str, object]],
    *,
    device_type: str,
    room_type: str | None,
    height_m: float | None,
    value_kind: str = "max_grid_spacing_m",
) -> RuleDecision:
    """Правило для висоти або причина, чому його не можна застосувати.

    Висоти немає — правила немає, причина «Не введено висоту». Висоти за
    замовчуванням не існує: невідома висота не підміняється числом.
    """
    if height_m is None or height_m <= 0:
        return RuleDecision(None, REASON_NO_HEIGHT)

    rule = select_rule_for_room(
        rules,
        device_type=device_type,
        room_type=room_type,
        room_height_m=height_m,
        value_kind=value_kind,
    )
    if rule is None:
        # Відрізняємо «для цього типу приладу правила розміщення взагалі немає»
        # (напр. немає правила-відстані для оповіщувачів) від «є, але не для цієї
        # висоти»: причина на рівні типу приладу, а не плутанина про висоту.
        has_rule_for_type = any(
            str(row.get("device_type") or "") == device_type
            and str(row.get("value_kind") or "") == value_kind
            for row in rules
        )
        reason = (
            f"Немає правила для висоти {height_m:g} м"
            if has_rule_for_type
            else REASON_NO_PLACEMENT_RULE
        )
        return RuleDecision(None, reason)
    return RuleDecision(rule)


@dataclass
class PlacementTarget:
    """Те, для чого розміщуємо: приміщення без зон або одна зона приміщення."""

    room_id: str | None
    zone_id: str | None
    room_name: str
    zone_name: str | None
    room_type: str | None
    height_m: float | None
    coords: list[tuple[float, float]]
    scope: str = SCOPE_ROOM
    # Якщо задано, розміщення для цього об'єкта не виконується, а причина
    # показується користувачу (наприклад, частина приміщення без зони).
    skip_reason: str | None = None
    # Площа об'єкта, м². Відома лише для залишку приміщення.
    area_m2: float | None = None


@dataclass
class PlacementOutcome:
    target: PlacementTarget
    status: str
    reason: str | None = None
    rule: RuleRecord | None = None
    devices: list[DevicePlacement] = field(default_factory=list)
    coverage_ratio: float | None = None
    warnings: list[str] = field(default_factory=list)
    violations: list[dict[str, Any]] = field(default_factory=list)
    rejected_candidate_count: int = 0


def row_coords(row: Mapping[str, Any]) -> list[tuple[float, float]]:
    """Контур ``polygon`` рядка rooms / room_zones як список (x, y)."""
    coords: list[tuple[float, float]] = []
    raw_polygon = row.get("polygon")
    if isinstance(raw_polygon, list):
        for point in raw_polygon:
            if isinstance(point, dict) and "x" in point and "y" in point:
                coords.append((float(point["x"]), float(point["y"])))
            elif isinstance(point, (list, tuple)) and len(point) >= 2:
                coords.append((float(point[0]), float(point[1])))
    return coords


def row_height_m(row: Mapping[str, Any]) -> float | None:
    """Висота з рядка rooms / room_zones; None, якщо не задана або некоректна."""
    raw = row.get("height")
    if raw is None:
        return None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def _shoelace_area(coords: Sequence[tuple[float, float]]) -> float:
    """Площа багатокутника в одиницях креслення² (формула шнурівки)."""
    if len(coords) < 3:
        return 0.0
    total = 0.0
    for index, (x1, y1) in enumerate(coords):
        x2, y2 = coords[(index + 1) % len(coords)]
        total += x1 * y2 - x2 * y1
    return abs(total) / 2.0


def _valid_shape(coords: Sequence[tuple[float, float]]) -> Polygon | None:
    """Багатокутник із контуру або None, якщо контур непридатний."""
    if len(coords) < 3:
        return None
    try:
        shape = Polygon(coords)
        if not shape.is_valid:
            shape = shape.buffer(0)
        return shape if not shape.is_empty and shape.area > 0 else None
    except Exception:  # noqa: BLE001 — зіпсований контур не має ламати розміщення
        return None


def zone_lies_inside_room(
    zone_coords: Sequence[tuple[float, float]],
    room_coords: Sequence[tuple[float, float]],
) -> bool:
    """Чи лежить зона в межах контуру приміщення (з допуском створення зони).

    Контур приміщення можна змінити після створення зон (вузити, зсунути). Тоді
    стара зона виходить за приміщення, і прилади в ній опинилися б поза ним. Якщо
    котрийсь контур непридатний, порівнювати нічого: це окремий випадок «Некоректний
    контур», і тут повертається True.
    """
    zone = _valid_shape(zone_coords)
    room = _valid_shape(room_coords)
    if zone is None or room is None:
        return True
    min_x, min_y, max_x, max_y = room.bounds
    tolerance = max(max_x - min_x, max_y - min_y) * ZONE_INSIDE_TOLERANCE_RATIO
    try:
        return bool(room.buffer(tolerance).covers(zone))
    except Exception:  # noqa: BLE001
        return False


def _uncovered_target(
    room: Mapping[str, Any],
    *,
    room_id: str | None,
    room_name: str,
    room_type: str | None,
    room_coords: list[tuple[float, float]],
    zone_rows: Sequence[Mapping[str, Any]],
) -> PlacementTarget | None:
    """Цільова «решта приміщення», якщо зони не покривають його повністю.

    Зони перевіряються при створенні: лежать усередині приміщення і не
    перекриваються (допуск 1 %), тож непокрита частка дорівнює
    1 − Σ площ зон / площа приміщення. Сюди передаються лише зони, які й зараз
    лежать у приміщенні (див. zone_lies_inside_room): зона, що вийшла за змінений
    контур, не закриває жодної його частини. Окремого контуру залишку не будуємо:
    для нього немає висоти, тож приладів він не отримує, але причина
    показується користувачу, а не губиться мовчки.
    """
    room_area = _shoelace_area(room_coords)
    if room_area <= 0:
        return None

    covered = sum(_shoelace_area(row_coords(zone)) for zone in zone_rows)
    uncovered_ratio = 1.0 - min(covered / room_area, 1.0)
    if uncovered_ratio <= UNCOVERED_TOLERANCE_RATIO:
        return None

    raw_area = room.get("area")
    area_m2: float | None = None
    if isinstance(raw_area, (int, float)) and raw_area > 0:
        area_m2 = round(float(raw_area) * uncovered_ratio, 2)

    size = f"{uncovered_ratio * 100:.0f} %"
    if area_m2 is not None:
        size = f"≈{area_m2:g} м², {size}"
    return PlacementTarget(
        room_id=room_id,
        zone_id=None,
        room_name=room_name,
        zone_name="Решта приміщення",
        room_type=room_type,
        height_m=None,
        coords=room_coords,
        scope=SCOPE_REMAINDER,
        skip_reason=(
            f"Частину приміщення ({size}) не віднесено до жодної зони: "
            "додайте зону з висотою для решти приміщення"
        ),
        area_m2=area_m2,
    )


def build_placement_targets(
    room_rows: Sequence[Mapping[str, Any]],
    zone_rows: Sequence[Mapping[str, Any]],
) -> list[PlacementTarget]:
    """Скласти перелік об'єктів розміщення.

    Приміщення з зонами розміщується окремо по кожній зоні за висотою зони
    (висота самого приміщення тоді не використовується). Приміщення без зон —
    за своєю висотою.

    Інваріант: кожна частина приміщення або обробляється, або має видиму причину
    пропуску. Тому:
    * якщо зони не покривають приміщення повністю, додається ціль «Решта
      приміщення» зі статусом «недостатньо даних» і поясненням;
    * зона, що вийшла за змінений контур приміщення, не розміщується й не
      зараховується в покриття: вона отримує причину, а її частина приміщення
      потрапляє в «Решту»;
    * приміщення без придатного контуру не відкидається мовчки, а потрапляє
      в результат із причиною «Некоректний контур».
    """
    zones_by_room: dict[str, list[Mapping[str, Any]]] = {}
    for zone in zone_rows:
        zones_by_room.setdefault(str(zone.get("room_id")), []).append(zone)

    targets: list[PlacementTarget] = []
    for room in room_rows:
        room_id = str(room["id"]) if room.get("id") else None
        room_name = str(room.get("name") or "").strip() or (room_id or "")
        room_type = str(room["type"]) if room.get("type") else None
        room_coords = row_coords(room)

        zones = zones_by_room.get(room_id or "", [])
        if zones:
            inside_zones: list[Mapping[str, Any]] = []
            for index, zone in enumerate(zones, start=1):
                zone_coords = row_coords(zone)
                # Інваріант «зона лежить у приміщенні» діє не лише при створенні
                # зони: контур приміщення могли змінити після цього.
                outside = not zone_lies_inside_room(zone_coords, room_coords)
                if not outside:
                    inside_zones.append(zone)
                targets.append(
                    PlacementTarget(
                        room_id=room_id,
                        zone_id=str(zone["id"]) if zone.get("id") else None,
                        room_name=room_name,
                        zone_name=str(zone.get("name") or "").strip()
                        or f"Зона {index}",
                        room_type=room_type,
                        height_m=row_height_m(zone),
                        coords=zone_coords,
                        scope=SCOPE_ZONE,
                        skip_reason=REASON_ZONE_OUTSIDE_ROOM if outside else None,
                    )
                )
            remainder = _uncovered_target(
                room,
                room_id=room_id,
                room_name=room_name,
                room_type=room_type,
                room_coords=room_coords,
                zone_rows=inside_zones,
            )
            if remainder is not None:
                targets.append(remainder)
            continue

        targets.append(
            PlacementTarget(
                room_id=room_id,
                zone_id=None,
                room_name=room_name,
                zone_name=None,
                room_type=room_type,
                height_m=row_height_m(room),
                coords=room_coords,
            )
        )
    return targets


def _wall_distance_m(
    rules: Sequence[Mapping[str, object]],
    *,
    device_type: str,
    room_type: str | None,
    height_m: float | None,
) -> float | None:
    """Відстань до стіни з правила ``max_wall_distance_m`` для цього типу/висоти.

    None, якщо такого правила немає — тоді розміщення бере половину кроку (той
    самий запасний поріг, що й у перевірці BIM-77). Значення — лише з правил.
    """
    if height_m is None or height_m <= 0:
        return None
    wall_rule = select_rule_for_room(
        rules,
        device_type=device_type,
        room_type=room_type,
        room_height_m=height_m,
        value_kind="max_wall_distance_m",
    )
    return wall_rule.threshold if wall_rule is not None else None


def place_targets(
    targets: Sequence[PlacementTarget],
    rules: Sequence[Mapping[str, object]],
    *,
    device_type: str = "smoke_detector",
    unit_scale_m: float | None = None,
) -> list[PlacementOutcome]:
    """Розмістити сповіщувачі для кожного об'єкта за правилом для його висоти.

    Об'єкт без висоти, без правила для висоти, із некоректним контуром або
    частина приміщення без зони не отримує приладів і має статус «недостатньо
    даних» з причиною; на решту це не впливає.
    """
    outcomes: list[PlacementOutcome] = []
    for target in targets:
        if target.skip_reason is not None:
            outcomes.append(
                PlacementOutcome(target, INSUFFICIENT_DATA, target.skip_reason)
            )
            continue

        if len(target.coords) < 3:
            outcomes.append(
                PlacementOutcome(target, INSUFFICIENT_DATA, REASON_BAD_OUTLINE)
            )
            continue

        decision = resolve_rule_for_height(
            rules,
            device_type=device_type,
            room_type=target.room_type,
            height_m=target.height_m,
        )
        if decision.rule is None:
            outcomes.append(
                PlacementOutcome(target, INSUFFICIENT_DATA, decision.reason)
            )
            continue

        try:
            devices = place_devices_from_rule(
                target.coords,
                decision.rule,
                unit_scale_m=unit_scale_m,
                max_wall_distance_m=_wall_distance_m(
                    rules,
                    device_type=device_type,
                    room_type=target.room_type,
                    height_m=target.height_m,
                ),
            )
        except ValueError:
            # Один зіпсований контур не повинен скасовувати розміщення в інших
            # приміщеннях: частина лишається видимою з причиною.
            outcomes.append(
                PlacementOutcome(
                    target,
                    INSUFFICIENT_DATA,
                    REASON_PLACEMENT_FAILED,
                    rule=decision.rule,
                )
            )
            continue
        outcomes.append(
            PlacementOutcome(target, PLACED, rule=decision.rule, devices=list(devices))
        )
    return outcomes


def _room_type_is_unset(room_type: str | None) -> bool:
    return is_room_type_unset(room_type)


def detector_device_type_for_room(
    rules: Sequence[Mapping[str, object]], room_type: str | None
) -> str:
    """Тип детектора для приміщення за його типом (BIM-221).

    За замовчуванням — димовий. Тепловий — лише якщо для цього типу приміщення в
    таблиці rules є правило теплового детектора (напр. кухня). Тобто тип приладу —
    з даних (умова ``room_types``), а не з коду: щоб приміщення певного типу
    використовувало тепловий детектор, треба додати правило ``heat_detector`` із
    цим типом у ``room_types``.
    """
    normalized = (room_type or "").strip().casefold()
    if _room_type_is_unset(room_type):
        return "smoke_detector"
    for row in rules:
        if str(row.get("device_type") or "") != "heat_detector":
            continue
        if str(row.get("value_kind") or "") != "max_grid_spacing_m":
            continue
        raw_room_types = row.get("room_types") or []
        if not isinstance(raw_room_types, (list, tuple)):
            continue
        room_types = {
            str(item).strip().casefold() for item in raw_room_types if str(item).strip()
        }
        if normalized in room_types:
            return "heat_detector"
    return "smoke_detector"


def resolve_detector_rule_for_room(
    rules: Sequence[Mapping[str, object]],
    *,
    room_type: str | None,
    height_m: float | None,
    value_kind: str = "max_grid_spacing_m",
) -> RuleDecision:
    """Спільний для GET креслення і POST /place вибір ТИПУ детектора + правила
    за типом приміщення й висотою (BIM-221).

    Єдине джерело правди, щоб статус на картці ДО розміщення й результат /place
    не розходились: напр. у кухні, де підходить теплове правило, а димове для
    цієї висоти — ні, обидва шляхи обирають однакові тип приладу й правило.

    * тип приміщення не задано (порожній / «unknown») → правила немає, причина
      ``REASON_ROOM_TYPE_UNKNOWN`` (критерій приймання №3);
    * інакше тип приладу — за ``detector_device_type_for_room`` (кухня → тепловий,
      решта → димовий), а правило — ``resolve_rule_for_height`` для цього типу.

    Статус правила (verified / needs_review) НЕ підвищується: повертається саме
    те правило, що в каталозі.
    """
    if _room_type_is_unset(room_type):
        return RuleDecision(None, REASON_ROOM_TYPE_UNKNOWN)
    device_type = detector_device_type_for_room(rules, room_type)
    return resolve_rule_for_height(
        rules,
        device_type=device_type,
        room_type=room_type,
        height_m=height_m,
        value_kind=value_kind,
    )


def place_detector_targets(
    targets: Sequence[PlacementTarget],
    rules: Sequence[Mapping[str, object]],
    *,
    unit_scale_m: float | None = None,
) -> list[PlacementOutcome]:
    """Розмістити детектори, обираючи тип приладу за типом приміщення (BIM-221).

    Відрізняється від ``place_targets`` двома речами:
    * тип приміщення не задано (порожній або «unknown») — приміщення отримує
      статус «недостатньо даних» і НЕ розміщується за загальним правилом
      (критерій приймання №3);
    * тип детектора (димовий / тепловий) береться за типом приміщення
      (``detector_device_type_for_room``), а вже потім для цього типу приладу
      обирається правило за висотою. Тип розміщеного приладу — у
      ``outcome.rule.device_type``.

    Вибір типу й правила — через спільний ``resolve_detector_rule_for_room``, щоб
    збігатися з карткою статусу в GET креслення.
    """
    outcomes: list[PlacementOutcome] = []
    for target in targets:
        if target.skip_reason is not None:
            outcomes.append(
                PlacementOutcome(target, INSUFFICIENT_DATA, target.skip_reason)
            )
            continue

        if len(target.coords) < 3:
            outcomes.append(
                PlacementOutcome(target, INSUFFICIENT_DATA, REASON_BAD_OUTLINE)
            )
            continue

        decision = resolve_detector_rule_for_room(
            rules,
            room_type=target.room_type,
            height_m=target.height_m,
        )
        if decision.rule is None:
            outcomes.append(
                PlacementOutcome(target, INSUFFICIENT_DATA, decision.reason)
            )
            continue

        wall_rule = (
            select_rule_for_room(
                rules,
                device_type=decision.rule.device_type,
                room_type=target.room_type,
                room_height_m=target.height_m,
                value_kind="max_wall_distance_m",
            )
            if target.height_m is not None and target.height_m > 0
            else None
        )
        rule_params = build_resolved_detector_rule(
            rules,
            grid_rule=decision.rule,
            wall_rule=wall_rule,
            room_type=target.room_type,
            height_m=target.height_m,
        )
        try:
            poly = Polygon(target.coords)
            if poly.is_empty or not poly.is_valid:
                repaired = normalize_polygon(target.coords)
                if repaired is None:
                    raise ValueError("Invalid or empty room polygon")
                poly = (
                    repaired
                    if isinstance(repaired, Polygon)
                    else max(repaired.geoms, key=lambda g: g.area)
                )
            axis_spacing_m = coverage_axis_spacing_m(
                decision.rule, rule_params.max_wall_dist_m
            )
            units_per_m = _meter_to_unit_scale(poly, axis_spacing_m, unit_scale_m)
            poly_m = normalize_polygon(scale_polygon_to_meters(poly, 1.0 / units_per_m))
            if poly_m is None:
                raise ValueError("Invalid or empty room polygon")
            pts_m, coverage, warnings = place_detectors_for_coverage(
                poly_m, rule_params
            )
            if coverage.coverage_check_failed or coverage.violations:
                serialized_violations = _serialize_coverage_violations(
                    coverage.violations, rule_params
                )
                if coverage.coverage_check_failed:
                    if not serialized_violations:
                        error_msg = coverage.error or REASON_PLACEMENT_FAILED
                        serialized_violations = [
                            {
                                "code": "coverage_check_failed",
                                "message": error_msg,
                                "rule_id": rule_params.db_id,
                                "ruleCode": rule_params.rule_id,
                                "details": {
                                    "ruleCode": rule_params.rule_id,
                                    "error": error_msg,
                                },
                            }
                        ]
                    outcome_status = INSUFFICIENT_DATA
                    outcome_reason = coverage.error or REASON_PLACEMENT_FAILED
                    outcome_cov_ratio: float | None = None
                else:
                    outcome_status = NEEDS_REVIEW
                    outcome_reason = (
                        "Авторозміщення не пройшло перевірку покриття: "
                        + "; ".join(v["message"] for v in serialized_violations)
                    )
                    outcome_cov_ratio = round(coverage.coverage_ratio, 4)
                outcomes.append(
                    PlacementOutcome(
                        target,
                        outcome_status,
                        outcome_reason,
                        rule=decision.rule,
                        devices=[],
                        coverage_ratio=outcome_cov_ratio,
                        warnings=list(warnings),
                        violations=serialized_violations,
                        rejected_candidate_count=len(pts_m),
                    )
                )
                continue
            devices = [
                DevicePlacement(
                    x=float(x * units_per_m),
                    y=float(y * units_per_m),
                    rule_id=decision.rule.id,
                )
                for (x, y) in pts_m
            ]
        except ValueError:
            outcomes.append(
                PlacementOutcome(
                    target,
                    INSUFFICIENT_DATA,
                    REASON_PLACEMENT_FAILED,
                    rule=decision.rule,
                )
            )
            continue
        outcomes.append(
            PlacementOutcome(
                target,
                PLACED,
                rule=decision.rule,
                devices=list(devices),
                coverage_ratio=round(coverage.coverage_ratio, 4),
                warnings=warnings,
            )
        )
    return outcomes


def describe_outcome(outcome: PlacementOutcome) -> dict[str, Any]:
    """Результат розміщення для відповіді API (POST /drawings/{id}/place)."""
    target = outcome.target
    rule = outcome.rule
    payload: dict[str, Any] = {
        "room_id": target.room_id,
        "zone_id": target.zone_id,
        "name": target.room_name,
        "zone_name": target.zone_name,
        "scope": target.scope,
        "height_m": target.height_m,
        "area_m2": target.area_m2,
        "status": outcome.status,
        "reason": outcome.reason,
        "device_count": len(outcome.devices),
        "coverage_ratio": outcome.coverage_ratio,
        "warnings": list(outcome.warnings),
        "violations": list(outcome.violations),
        "rejected_candidate_count": outcome.rejected_candidate_count,
        "rule": None
        if rule is None
        else {
            "id": rule.id,
            "rule_id": rule.rule_id,
            "name": rule.name,
            "grid_step_m": rule.threshold,
            "protected_area_m2": rule.max_protected_area_m2,
            "applied_step_m": effective_grid_step_m(rule),
            "document": rule.document,
            "clause": rule.clause,
            "verification_status": rule.status,
        },
    }
    return payload


def summarize_outcomes(outcomes: Sequence[PlacementOutcome]) -> dict[str, Any]:
    """Підсумок для клієнта: чи оброблено все і що саме пропущено та чому.

    ``placement_status``: ``complete`` — усе оброблено; ``partial`` — частину
    пропущено; ``insufficient_data`` — не розміщено жодного приладу.
    """
    skipped: list[dict[str, Any]] = []
    for outcome in outcomes:
        if outcome.status == PLACED and not outcome.violations:
            continue
        item: dict[str, Any] = {
            "room_id": outcome.target.room_id,
            "zone_id": outcome.target.zone_id,
            "name": outcome.target.room_name,
            "zone_name": outcome.target.zone_name,
            "scope": outcome.target.scope,
            "reason": outcome.reason,
        }
        if outcome.violations or outcome.rejected_candidate_count:
            item["status"] = outcome.status
            item["rule_id"] = outcome.rule.rule_id if outcome.rule is not None else None
            item["rule_db_id"] = outcome.rule.id if outcome.rule is not None else None
            item["violations"] = list(outcome.violations)
            item["rejected_candidate_count"] = outcome.rejected_candidate_count
        skipped.append(item)
    if not skipped:
        placement_status = PLACEMENT_COMPLETE
    elif not any(
        outcome.status == PLACED and not outcome.violations and outcome.devices
        for outcome in outcomes
    ):
        placement_status = PLACEMENT_INSUFFICIENT_DATA
    else:
        placement_status = PLACEMENT_PARTIAL
    return {
        "placement_status": placement_status,
        "device_count": sum(
            len(outcome.devices)
            for outcome in outcomes
            if outcome.status == PLACED and not outcome.violations
        ),
        "skipped": skipped,
        "rooms": [
            {
                "room_id": outcome.target.room_id,
                "zone_id": outcome.target.zone_id,
                "name": outcome.target.room_name,
                "zone_name": outcome.target.zone_name,
                "scope": outcome.target.scope,
                "rule_id": outcome.rule.rule_id if outcome.rule is not None else None,
                "device_count": len(outcome.devices),
                "coverage_ratio": outcome.coverage_ratio,
                "status": outcome.status,
                "reason": outcome.reason,
                "warnings": list(outcome.warnings),
                **(
                    {
                        "rule_db_id": (
                            outcome.rule.id if outcome.rule is not None else None
                        ),
                        "violations": list(outcome.violations),
                        "rejected_candidate_count": outcome.rejected_candidate_count,
                    }
                    if (outcome.violations or outcome.rejected_candidate_count)
                    else {}
                ),
            }
            for outcome in outcomes
        ],
    }
