#!/usr/bin/env bash
# BIM-298: доводить «на чистій БД після імпорту результат такий самий, як було,
# коли норми сиділи в міграціях» — відтворювано, на реальному PostgreSQL.
#
#   PGHOST=localhost PGPORT=5432 PGUSER=postgres supabase/tests/check_rules_data.sh
#
# Кроки:
#   1. чиста БД + stubs + усі міграції (які вже НЕ містять даних норм);
#   2. перевірка, що міграції дають 0 правил (дані справді винесено);
#   3. завантаження supabase/data/rules.csv через supabase/data/load_rules.sql;
#   4. supabase/tests/rules_data_assertions.sql — ті самі інваріанти, що раніше
#      перевіряв assertions.sql (12 правил висоти, ручні 30/50, оповіщувачі тощо);
#   5. повторне завантаження + ті самі перевірки (ідемпотентність upsert).
set -euo pipefail
export LC_ALL=C

ROOT=$(git rev-parse --show-toplevel)
MIG="$ROOT/supabase/migrations"
TESTS="$ROOT/supabase/tests"
CSV="$ROOT/supabase/data/rules.csv"
LOADER="$ROOT/supabase/data/load_rules.sql"
WORK=$(mktemp -d)
DB="rulesdata_$(date +%s)_$$_${RANDOM}"
CREATED=0

cleanup() { rm -rf "$WORK"; [ "$CREATED" = 1 ] && dropdb --if-exists "$DB" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

for tool in git psql createdb dropdb; do
  command -v "$tool" >/dev/null 2>&1 || fail "required tool not found: $tool"
done
sv=$(psql -X -At -d postgres -c "show server_version_num" 2>/dev/null || true)
case "$sv" in ''|*[!0-9]*) fail "PostgreSQL not reachable (set PGHOST/PGPORT/PGUSER)";; esac

run() { psql -X -q -v ON_ERROR_STOP=1 -d "$DB" "$@" >/dev/null 2>"$WORK/err" || { cat "$WORK/err" >&2; fail "${*}"; }; }
count() { psql -X -At -d "$DB" -c "select count(*) from public.rules"; }

createdb "$DB" >/dev/null 2>"$WORK/err" || { cat "$WORK/err" >&2; fail "cannot create $DB"; }
CREATED=1

run -f "$TESTS/supabase_stubs.sql"
for f in $(ls "$MIG"/*.sql | sort); do run -f "$f"; done
echo "OK 1: stubs + усі міграції застосовано"

[ "$(count)" = "0" ] || fail "міграції мають давати 0 правил, а дали $(count)"
echo "OK 2: міграції не містять даних норм (0 правил)"

# \copy не інтерполює psql-змінні в шляху, тож підставляємо абсолютний шлях у копію.
sed "s#__CSVPATH__#$CSV#" "$LOADER" > "$WORK/load.sql"
run -f "$WORK/load.sql"
run -f "$TESTS/rules_data_assertions.sql"
echo "OK 3: rules.csv завантажено ($(count) правил); інваріанти даних збережено"

run -f "$WORK/load.sql"
[ "$(count)" = "24" ] || fail "повторний імпорт змінив кількість: $(count)"
run -f "$TESTS/rules_data_assertions.sql"
echo "OK 4: повторний імпорт ідемпотентний; інваріанти збережено"

echo "RULES DATA CHECK PASSED"
