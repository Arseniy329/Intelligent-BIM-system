"""CSV-імпорт каталогу правил (BIM-298).

Дані норм більше не зашиті в міграціях — вони живуть у `supabase/data/rules.csv`
і завантажуються адміністратором через `POST /api/v1/rules/import`. Цей модуль —
чистий парсер+валідатор: він НЕ ходить у мережу й НЕ пише в БД. Валідація дзеркалить
CHECK-обмеження таблиці `rules` (міграція 005), щоб недопустимий рядок повертався
як помилка по рядку, а не як 500 на вставці.

Той самий парсер використовують і роутер (для API-імпорту), і перевірка
еквівалентності (supabase/tests), тож «файл даних == поточні міграції» тестується
на реальному коді імпорту.
"""

from __future__ import annotations

import csv
import io
import json
from dataclasses import dataclass, field
from typing import Any

# Дзеркало CHECK-обмежень таблиці rules (міграція 005_rule_catalog.sql).
DEVICE_TYPES = {"smoke_detector", "heat_detector", "sounder", "manual_call_point"}
VALUE_KINDS = {
    "max_grid_spacing_m",
    "max_protected_area_m2",
    "max_wall_distance_m",
    "min_wall_clearance_m",
    "min_sound_level_dba",
}
STATUSES = {"verified", "needs_review"}

# Колонки файлу даних. Порядок — як у supabase/data/rules.csv.
COLUMNS = [
    "rule_id",
    "name",
    "device_type",
    "document",
    "clause",
    "conditions",
    "value",
    "value_kind",
    "room_types",
    "min_height_m",
    "max_height_m",
    "source_url",
    "status",
    "verification_status",
]


@dataclass
class RowError:
    """Помилки одного рядка файлу (1-based номер рядка даних, без заголовка)."""

    row: int
    rule_id: str | None
    messages: list[str]


@dataclass
class ImportResult:
    """Результат парсингу: валідні payload-и для upsert і помилки по рядках."""

    rows: list[dict[str, Any]] = field(default_factory=list)
    errors: list[RowError] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors

    @property
    def total(self) -> int:
        return len(self.rows) + len(self.errors)


def _clean(raw: str | None) -> str:
    return (raw or "").strip()


def _num(raw: str | None) -> float | None:
    text = _clean(raw)
    if text == "":
        return None
    return float(text)  # ValueError обробляється викликачем


def _room_types(raw: str | None) -> list[str]:
    # ';'-роздільник; порожнє => [] (колонка NOT NULL DEFAULT '{}').
    return [part.strip() for part in _clean(raw).split(";") if part.strip()]


def parse_rules_csv(text: str) -> ImportResult:
    """Розбирає й валідує CSV каталогу правил.

    Повертає валідні рядки (готові payload-и для `rules`) і помилки по рядках.
    Жоден некоректний рядок не потрапляє в `rows`.
    """
    result = ImportResult()

    reader = csv.DictReader(io.StringIO(text))
    header = reader.fieldnames
    if header is None:
        result.errors.append(RowError(row=0, rule_id=None, messages=["Порожній файл"]))
        return result

    missing = [c for c in COLUMNS if c not in header]
    if missing:
        result.errors.append(
            RowError(
                row=0,
                rule_id=None,
                messages=[f"Відсутні колонки: {', '.join(missing)}"],
            )
        )
        return result

    seen_rule_ids: set[str] = set()

    for index, raw_row in enumerate(reader, start=1):
        messages: list[str] = []
        rule_id = _clean(raw_row.get("rule_id"))
        name = _clean(raw_row.get("name"))

        if rule_id == "":
            messages.append("rule_id обов'язковий")
        elif rule_id in seen_rule_ids:
            messages.append(f"дубльований rule_id у файлі: {rule_id}")
        if name == "":
            messages.append("name обов'язковий")

        device_type = _clean(raw_row.get("device_type")) or None
        if device_type is not None and device_type not in DEVICE_TYPES:
            messages.append(f"device_type поза переліком: {device_type}")

        value_kind = _clean(raw_row.get("value_kind")) or None
        if value_kind is not None and value_kind not in VALUE_KINDS:
            messages.append(f"value_kind поза переліком: {value_kind}")

        value: float | None = None
        try:
            value = _num(raw_row.get("value"))
        except ValueError:
            messages.append("value має бути числом")
        if value is not None and value <= 0:
            messages.append("value має бути > 0")
        elif value is None and "value має бути числом" not in messages:
            messages.append("value обов'язковий")

        min_h = max_h = None
        try:
            min_h = _num(raw_row.get("min_height_m"))
        except ValueError:
            messages.append("min_height_m має бути числом")
        try:
            max_h = _num(raw_row.get("max_height_m"))
        except ValueError:
            messages.append("max_height_m має бути числом")
        if min_h is not None and max_h is not None and min_h > max_h:
            messages.append("min_height_m має бути <= max_height_m")

        status = _clean(raw_row.get("status")) or None
        verification_status = _clean(raw_row.get("verification_status")) or None
        if verification_status is None:
            messages.append("verification_status обов'язковий")
        elif verification_status not in STATUSES:
            messages.append(
                f"verification_status поза переліком: {verification_status}"
            )
        if status is not None and status not in STATUSES:
            messages.append(f"status поза переліком: {status}")

        clause = _clean(raw_row.get("clause"))
        source_url = _clean(raw_row.get("source_url"))
        # rules_verified_source_check: verified вимагає clause і source_url.
        if verification_status == "verified" and (clause == "" or source_url == ""):
            messages.append("verified вимагає заповнених clause і source_url")

        conditions: Any = {}
        conditions_raw = _clean(raw_row.get("conditions"))
        if conditions_raw != "":
            try:
                conditions = json.loads(conditions_raw)
            except json.JSONDecodeError:
                messages.append("conditions має бути коректним JSON")
        if not isinstance(conditions, dict):
            messages.append("conditions має бути JSON-об'єктом")

        if messages:
            result.errors.append(
                RowError(row=index, rule_id=rule_id or None, messages=messages)
            )
            continue

        seen_rule_ids.add(rule_id)
        result.rows.append(
            {
                "rule_id": rule_id,
                "name": name,
                "device_type": device_type,
                "document": _clean(raw_row.get("document")) or None,
                "clause": clause or None,
                "conditions": conditions,
                # value і threshold тримаємо рівними; тригер
                # sync_rule_value_and_threshold синхронізує їх, але задаємо
                # обидва явно для детермінованості.
                "value": value,
                "threshold": value,
                "value_kind": value_kind,
                "room_types": _room_types(raw_row.get("room_types")),
                "min_height_m": min_h,
                "max_height_m": max_h,
                "source_url": source_url or None,
                "status": status or verification_status,
                "verification_status": verification_status,
            }
        )

    return result
