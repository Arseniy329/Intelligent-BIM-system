-- Завантажувач каталогу правил із CSV у таблицю public.rules (BIM-298).
-- Відтворюваний, детермінований шлях для чистої БД, CI та локальної розробки.
-- Семантика рядків збігається з API-імпортом (parse_rules_csv): conditions -> jsonb,
-- room_types ';' -> text[], threshold = value. Повторний запуск оновлює значення.
--
-- __CSVPATH__ — плейсхолдер абсолютного шляху до CSV: підставляється викликачем
-- (supabase/tests/check_rules_data.sh), бо \copy не інтерполює psql-змінні у шляху.
-- Приклад:
--   sed "s#__CSVPATH__#$PWD/supabase/data/rules.csv#" supabase/data/load_rules.sql \
--     | psql -v ON_ERROR_STOP=1 -d "$DB"
begin;

create temporary table rules_stage (
  rule_id text,
  name text,
  device_type text,
  document text,
  clause text,
  conditions text,
  value numeric,
  value_kind text,
  room_types text,
  min_height_m numeric,
  max_height_m numeric,
  source_url text,
  status text,
  verification_status text
) on commit drop;

\copy rules_stage from '__CSVPATH__' with (format csv, header true)

insert into public.rules (
  rule_id, name, device_type, document, clause, conditions,
  value, threshold, value_kind, room_types, min_height_m, max_height_m,
  source_url, status, verification_status
)
select
  rule_id,
  name,
  nullif(device_type, ''),
  nullif(document, ''),
  nullif(clause, ''),
  coalesce(nullif(conditions, '')::jsonb, '{}'::jsonb),
  value,
  value,  -- threshold = value (тригер sync_rule_value_and_threshold тримає їх рівними)
  nullif(value_kind, ''),
  coalesce(string_to_array(nullif(room_types, ''), ';'), '{}'::text[]),
  min_height_m,
  max_height_m,
  nullif(source_url, ''),
  coalesce(nullif(status, ''), verification_status),
  verification_status
from rules_stage
on conflict (rule_id) do update set
  name = excluded.name,
  device_type = excluded.device_type,
  document = excluded.document,
  clause = excluded.clause,
  conditions = excluded.conditions,
  value = excluded.value,
  threshold = excluded.threshold,
  value_kind = excluded.value_kind,
  room_types = excluded.room_types,
  min_height_m = excluded.min_height_m,
  max_height_m = excluded.max_height_m,
  source_url = excluded.source_url,
  status = excluded.status,
  verification_status = excluded.verification_status;

commit;
