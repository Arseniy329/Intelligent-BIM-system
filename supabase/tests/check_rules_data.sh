#!/usr/bin/env bash
# BIM-298: доводить штатний шлях ініціалізації каталогу — відтворювано, на реальному
# PostgreSQL. Той самий валідатор (parse_rules_csv), що й API, через bootstrap
# (load_catalog) наповнює чисту БД; далі — реальний виклик resolver.
#
#   PGHOST=localhost PGPORT=5432 PGUSER=postgres supabase/tests/check_rules_data.sh
#
# Кроки:
#   1. чиста БД + stubs + усі міграції (які вже НЕ містять даних норм);
#   2. gate: міграції дають 0 правил (дані справді винесено);
#   3. BOOTSTRAP: python -m src.modules.rules.load_catalog -> SQL -> psql
#      (той самий парсер, що й POST /rules/import); gate на порожній/невалідний каталог;
#   4. rules_data_assertions.sql — ті самі інваріанти, що раніше були в assertions.sql;
#   5. РЕАЛЬНИЙ resolver: select_rule_for_room проти завантаженого каталогу;
#   6. upgrade: попередній стан (із власними UUID) -> повторний bootstrap:
#      UUID збережено, значення оновлено (ідемпотентність + погоджені зміни).
set -euo pipefail
export LC_ALL=C

ROOT=$(git rev-parse --show-toplevel)
MIG="$ROOT/supabase/migrations"
TESTS="$ROOT/supabase/tests"
CSV="$ROOT/supabase/data/rules.csv"
API="$ROOT/apps/api"
WORK=$(mktemp -d)
DB="rulesdata_$(date +%s)_$$_${RANDOM}"
CREATED=0

cleanup() { rm -rf "$WORK"; [ "$CREATED" = 1 ] && dropdb --if-exists "$DB" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

for tool in git psql createdb dropdb python3; do
  command -v "$tool" >/dev/null 2>&1 || fail "required tool not found: $tool"
done
sv=$(psql -X -At -d postgres -c "show server_version_num" 2>/dev/null || true)
case "$sv" in ''|*[!0-9]*) fail "PostgreSQL not reachable (set PGHOST/PGPORT/PGUSER)";; esac

run() { psql -X -q -v ON_ERROR_STOP=1 -d "$DB" "$@" >/dev/null 2>"$WORK/err" || { cat "$WORK/err" >&2; fail "${*}"; }; }
count() { psql -X -At -d "$DB" -c "select count(*) from public.rules"; }

# Крок bootstrap каталогу: валідація + SQL (gate кодом виходу load_catalog).
bootstrap() {
  if ! PYTHONPATH="$API" python3 -m src.modules.rules.load_catalog "$CSV" > "$WORK/catalog.sql" 2>"$WORK/boot.err"; then
    cat "$WORK/boot.err" >&2
    fail "bootstrap каталогу не пройшов валідацію (gate готовності)"
  fi
  run -f "$WORK/catalog.sql"
  [ "$(count)" != "0" ] || fail "каталог порожній після bootstrap — середовище не готове"
}

createdb "$DB" >/dev/null 2>"$WORK/err" || { cat "$WORK/err" >&2; fail "cannot create $DB"; }
CREATED=1

run -f "$TESTS/supabase_stubs.sql"
for f in $(ls "$MIG"/*.sql | sort); do run -f "$f"; done
echo "OK 1: stubs + усі міграції застосовано"

[ "$(count)" = "0" ] || fail "міграції мають давати 0 правил, а дали $(count)"
echo "OK 2: міграції не містять даних норм (0 правил)"

bootstrap
run -f "$TESTS/rules_data_assertions.sql"
echo "OK 3: bootstrap наповнив каталог ($(count) правил); інваріанти даних збережено"

# Реальний виклик resolver проти завантаженого каталогу.
psql -X -At -d "$DB" -c "select coalesce(json_agg(r), '[]') from public.rules r" \
  | PYTHONPATH="$API" python3 "$TESTS/resolver_smoke.py" >"$WORK/res.out" 2>"$WORK/res.err" \
  || { cat "$WORK/res.err" >&2; fail "resolver проти каталогу не повернув очікуване правило"; }
echo "OK 4: $(cat "$WORK/res.out")"

# Upgrade: зафіксувати UUID наявних рядків, змінити одне значення «вручну»
# (імітація попередньо задеплоєного стану), потім повторний bootstrap.
BEFORE=$(psql -X -At -d "$DB" -c "select id from public.rules where rule_id='SMOKE_GRID_HEIGHT_3_5_6'")
run -c "update public.rules set value=1, threshold=1 where rule_id='SMOKE_GRID_HEIGHT_3_5_6'"
bootstrap
AFTER=$(psql -X -At -d "$DB" -c "select id from public.rules where rule_id='SMOKE_GRID_HEIGHT_3_5_6'")
NEWVAL=$(psql -X -At -d "$DB" -c "select value from public.rules where rule_id='SMOKE_GRID_HEIGHT_3_5_6'")
[ "$BEFORE" = "$AFTER" ] || fail "upgrade не зберіг UUID: $BEFORE -> $AFTER"
[ "$NEWVAL" = "8.5" ] || fail "upgrade не відновив погоджене значення (очікувано 8.5, маємо $NEWVAL)"
[ "$(count)" = "24" ] || fail "upgrade змінив кількість правил: $(count)"
run -f "$TESTS/rules_data_assertions.sql"
echo "OK 5: upgrade зберіг UUID і відновив погоджені значення (ідемпотентно)"

echo "RULES DATA CHECK PASSED"
