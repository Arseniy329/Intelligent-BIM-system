"""Реальний виклик resolver-а проти ЗАВАНТАЖЕНОГО каталогу (BIM-298, P1).

Читає рядки public.rules як JSON зі stdin (їх подає check_rules_data.sh після
bootstrap на чистій БД) і викликає справжній select_rule_for_room. Доводить, що
шлях «чиста БД → каталог → resolver» дає правило, а не None (без каталогу
авторозміщення було б порожнім).

Запуск:
  psql -At -d "$DB" -c "select coalesce(json_agg(r), '[]') from public.rules r" \
    | PYTHONPATH=apps/api python3 supabase/tests/resolver_smoke.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

API_DIR = Path(__file__).resolve().parents[2] / "apps" / "api"
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from src.modules.placement.service import select_rule_for_room  # noqa: E402


def main() -> int:
    rules = json.load(sys.stdin)
    if not isinstance(rules, list) or not rules:
        print("resolver_smoke: порожній каталог", file=sys.stderr)
        return 1

    # Кожен кейс: (опис, kwargs, очікуваний rule_id).
    cases = [
        (
            "димовий крок, висота 4.0 м",
            {"device_type": "smoke_detector", "room_type": None, "room_height_m": 4.0},
            "SMOKE_GRID_HEIGHT_3_5_6",
        ),
        (
            "ручний сповіщувач (суворіший крок 30 м)",
            {
                "device_type": "manual_call_point",
                "room_type": None,
                "room_height_m": None,
            },
            "MANUAL_CALL_POINT_SPACING_DSTU",
        ),
        (
            "кухня — тепловий, висота 3.0 м",
            {
                "device_type": "heat_detector",
                "room_type": "kitchen",
                "room_height_m": 3.0,
            },
            "KITCHEN_HEAT_GRID_H_3_5",
        ),
    ]

    failures = 0
    for desc, kwargs, expected in cases:
        rule = select_rule_for_room(rules, value_kind="max_grid_spacing_m", **kwargs)
        if rule is None:
            print(
                f"resolver_smoke FAIL [{desc}]: None (каталог не дав правила)",
                file=sys.stderr,
            )
            failures += 1
        elif rule.rule_id != expected:
            print(
                f"resolver_smoke FAIL [{desc}]: {rule.rule_id} != {expected}",
                file=sys.stderr,
            )
            failures += 1

    if failures:
        return 1
    print(f"resolver_smoke OK: {len(cases)} кейси, каталог із {len(rules)} правил")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
