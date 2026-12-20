#!/usr/bin/env bash
# BIM-297: відтворюваний тест заявленого сценарію ОНОВЛЕННЯ до міграції 021.
#
#   PGHOST=localhost PGPORT=5432 PGUSER=postgres \
#     supabase/tests/test_reconcile_021.sh
#
# НЕ використовує prod-даних і не чіпає prod. Усе на ізольованому локальному Postgres.
#
# Сценарій:
#   1. чиста БД + stubs + міграції 001–020 (цільова база до 021);
#   2. reconcile_021/legacy_schema.sql → синтетичний «legacy»-дрейф (як на проді до 021);
#   3. reconcile_021/seed.sql → синтетичні рядки в legacy-схему;
#   4. міграція 021 → reconcile_021/assert_after.sql (рядки збережено, контракти є,
#      insert креслення БЕЗ file_path проходить — контракт нового коду create_drawing);
#   5. 021 ПОВТОРНО → той самий assert (ідемпотентність, без помилок).
#
# Це перевіряє застосунок-контракт (insert-payload) проти РЕАЛЬНОЇ міграованої схеми
# на реальному Postgres, без моків БД. Повний HTTP-шлях create_drawing зі справжнім
# Supabase Storage тут НЕ піднімається (немає сторіджу в пісочниці) — його місце в
# CI/staging; див. README_review_fix.md.
set -euo pipefail
export LC_ALL=C

ROOT=$(git rev-parse --show-toplevel)
MIG="$ROOT/supabase/migrations"
TESTS="$ROOT/supabase/tests"
FIX="$TESTS/reconcile_021"
WORK=$(mktemp -d)
RUN_ID="$(date +%s)_$$_${RANDOM}"
DB="reconcile021_${RUN_ID}"
CREATED=0

cleanup() {
  rm -rf "$WORK"
  [ "$CREATED" = "1" ] && dropdb --if-exists "$DB" >/dev/null 2>&1 || true
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

for tool in git psql createdb dropdb; do
  command -v "$tool" >/dev/null 2>&1 || fail "required tool not found: $tool"
done
sv=$(psql -X -At -d postgres -c "show server_version_num" 2>/dev/null || true)
case "$sv" in ''|*[!0-9]*) fail "PostgreSQL not reachable (set PGHOST/PGPORT/PGUSER)";; esac

apply() { # file...
  local f
  for f in "$@"; do
    psql -X -q -v ON_ERROR_STOP=1 -d "$DB" -f "$f" >/dev/null 2>"$WORK/err.txt" \
      || { cat "$WORK/err.txt" >&2; fail "$(basename "$f")"; }
  done
}

createdb "$DB" >/dev/null 2>"$WORK/err.txt" \
  || { cat "$WORK/err.txt" >&2; fail "cannot create database $DB"; }
CREATED=1

# 1. stubs + 001–020 (усе, крім 021)
apply "$TESTS/supabase_stubs.sql"
BASE=$(ls "$MIG"/*.sql | sort | grep -v '/021_')
apply $BASE
echo "OK 1: base schema (001–020) applied"

# 2. synthetic legacy drift
apply "$FIX/legacy_schema.sql"
echo "OK 2: synthetic legacy drift applied (no prod data)"

# 3. seed synthetic rows
apply "$FIX/seed.sql"
echo "OK 3: synthetic rows seeded"

# 4. apply 021 + assert
apply "$MIG/021_reconcile_schema.sql"
apply "$FIX/assert_after.sql"
echo "OK 4: 021 applied; rows & contracts preserved; new-code insert (no file_path) works"

# 5. idempotent re-run
apply "$MIG/021_reconcile_schema.sql"
apply "$FIX/assert_after.sql"
echo "OK 5: 021 re-run is idempotent; asserts still hold"

echo "RECONCILE 021 UPGRADE TEST PASSED"
