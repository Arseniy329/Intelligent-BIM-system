"""Bootstrap каталогу правил (BIM-298): один валідатор для API і для setup/CI.

Читає файл даних (supabase/data/rules.csv), валідує його ТИМ САМИМ парсером, що й
API-імпорт (`parse_rules_csv`), і друкує детерміновані `INSERT ... ON CONFLICT`
у stdout для застосування через psql. Так авторозміщення на чистій БД має каталог,
а штатний bootstrap і API не розходяться в тому, які рядки приймають.

Коди виходу (gate готовності середовища):
  0 — усі рядки валідні, SQL згенеровано;
  2 — у файлі є невалідні рядки (помилки по рядках у stderr) — нічого не друкуємо;
  3 — файл не містить жодного правила (порожній каталог).

Використання (крок ініціалізації після міграцій):
  PYTHONPATH=apps/api python3 -m src.modules.rules.load_catalog \
      supabase/data/rules.csv | psql -v ON_ERROR_STOP=1 -d "$DB"
"""

from __future__ import annotations

import sys
from collections.abc import Sequence
from pathlib import Path

from src.modules.rules.import_service import COLUMNS, parse_rules_csv

# Колонки запису в БД (value дублюється в threshold).
_DB_COLUMNS = [
    "rule_id",
    "name",
    "device_type",
    "document",
    "clause",
    "conditions",
    "value",
    "threshold",
    "value_kind",
    "room_types",
    "min_height_m",
    "max_height_m",
    "source_url",
    "status",
    "verification_status",
]


def _text_lit(value: str | None) -> str:
    if value is None:
        return "null"
    return "'" + value.replace("'", "''") + "'"


def _num_lit(value: float | None) -> str:
    if value is None:
        return "null"
    # Ціле значення пишемо без '.0', щоб numeric мав ту саму шкалу, що й раніше
    # в міграціях (9, а не 9.0) — тоді збережені рядки байт-у-байт ті самі.
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return repr(value)


def _json_lit(value: object) -> str:
    import json

    return _text_lit(json.dumps(value, ensure_ascii=False, allow_nan=False)) + "::jsonb"


def _array_lit(values: Sequence[str]) -> str:
    if not values:
        return "'{}'::text[]"
    inner = ", ".join(_text_lit(v) for v in values)
    return f"array[{inner}]::text[]"


def _row_sql(row: dict[str, object]) -> str:
    cells = [
        _text_lit(row["rule_id"]),  # type: ignore[arg-type]
        _text_lit(row["name"]),  # type: ignore[arg-type]
        _text_lit(row["device_type"]),  # type: ignore[arg-type]
        _text_lit(row["document"]),  # type: ignore[arg-type]
        _text_lit(row["clause"]),  # type: ignore[arg-type]
        _json_lit(row["conditions"]),
        _num_lit(row["value"]),  # type: ignore[arg-type]
        _num_lit(row["threshold"]),  # type: ignore[arg-type]
        _text_lit(row["value_kind"]),  # type: ignore[arg-type]
        _array_lit(row["room_types"]),  # type: ignore[arg-type]
        _num_lit(row["min_height_m"]),  # type: ignore[arg-type]
        _num_lit(row["max_height_m"]),  # type: ignore[arg-type]
        _text_lit(row["source_url"]),  # type: ignore[arg-type]
        _text_lit(row["status"]),  # type: ignore[arg-type]
        _text_lit(row["verification_status"]),  # type: ignore[arg-type]
    ]
    return "  (" + ", ".join(cells) + ")"


def build_sql(rows: list[dict[str, object]]) -> str:
    """Детермінований `INSERT ... ON CONFLICT DO UPDATE` для валідних рядків."""
    cols = ", ".join(_DB_COLUMNS)
    updates = ",\n  ".join(f"{c} = excluded.{c}" for c in _DB_COLUMNS if c != "rule_id")
    values = ",\n".join(_row_sql(r) for r in rows)
    return (
        "begin;\n"
        f"insert into public.rules ({cols})\nvalues\n{values}\n"
        f"on conflict (rule_id) do update set\n  {updates};\n"
        "commit;\n"
    )


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        print("usage: load_catalog.py <rules.csv>", file=sys.stderr)
        return 2
    text = Path(args[0]).read_text(encoding="utf-8-sig")
    result = parse_rules_csv(text)

    if result.errors:
        print(
            f"catalog invalid: {len(result.errors)} невалідних рядків "
            f"(очікувані колонки: {', '.join(COLUMNS)})",
            file=sys.stderr,
        )
        for err in result.errors:
            print(
                f"  row {err.row} [{err.rule_id or '-'}]: {'; '.join(err.messages)}",
                file=sys.stderr,
            )
        return 2

    if not result.rows:
        print("catalog empty: жодного правила у файлі", file=sys.stderr)
        return 3

    sys.stdout.write(build_sql(result.rows))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
