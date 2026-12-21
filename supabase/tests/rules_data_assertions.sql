-- Перевірки ДАНИХ правил (BIM-298): запускати на чистій БД ПІСЛЯ імпорту
-- supabase/data/rules.csv (див. supabase/tests/check_rules_data.sh).
-- Доводить: «на чистій БД після імпорту результат такий самий, як було,
-- коли норми сиділи в міграціях». Перенесено з assertions.sql, бо міграції
-- більше не містять даних норм.

-- Загальна кількість правил з файлу даних.
do $$ begin
  if (select count(*) from public.rules) <> 24 then
    raise exception 'expected 24 rules after import, found %', (select count(*) from public.rules);
  end if;
end $$;

-- ── BIM-73: правила за висотою ──────────────────────────────────────────────
do $$
declare
  n int;
begin
  select count(*) into n from public.rules
  where rule_id in (
    'SMOKE_GRID_HEIGHT_3_5_6', 'SMOKE_GRID_HEIGHT_6_10', 'SMOKE_GRID_HEIGHT_10_12',
    'SMOKE_WALL_HEIGHT_3_5_6', 'SMOKE_WALL_HEIGHT_6_10', 'SMOKE_WALL_HEIGHT_10_12',
    'HEAT_GRID_HEIGHT_3_5', 'HEAT_GRID_HEIGHT_3_5_6', 'HEAT_GRID_HEIGHT_6_9',
    'HEAT_WALL_HEIGHT_3_5', 'HEAT_WALL_HEIGHT_3_5_6', 'HEAT_WALL_HEIGHT_6_9');
  if n <> 12 then
    raise exception 'expected 12 height rules, found %', n;
  end if;

  select count(*) into n from public.rules
  where rule_id in ('HEAT_GRID_HEIGHT_6_9', 'HEAT_WALL_HEIGHT_6_9')
    and verification_status = 'needs_review';
  if n <> 2 then
    raise exception 'heat 6-9 m rules must stay needs_review, found %', n;
  end if;

  select count(*) into n from (
    select rule_id from public.rules group by rule_id having count(*) > 1
  ) duplicated;
  if n <> 0 then
    raise exception 'rule_id must be unique';
  end if;
end
$$;

-- ── BIM-75: правила ручних сповіщувачів ─────────────────────────────────────
do $$
declare
  n integer;
begin
  select count(*) into n from public.rules
  where rule_id in ('MANUAL_CALL_POINT_SPACING_DSTU', 'MANUAL_CALL_POINT_SPACING_DBN')
    and device_type = 'manual_call_point'
    and verification_status = 'verified';
  if n <> 2 then
    raise exception 'expected 2 verified manual call point rules, found %', n;
  end if;
  if (select value from public.rules where rule_id = 'MANUAL_CALL_POINT_SPACING_DSTU') <> 30
     or (select value from public.rules where rule_id = 'MANUAL_CALL_POINT_SPACING_DBN') <> 50 then
    raise exception 'manual call point spacing must be 30 m (DSTU) and 50 m (DBN)';
  end if;
end
$$;

-- ── BIM-76: правила розміщення оповіщувачів ─────────────────────────────────
do $$
declare
  n integer;
begin
  -- Два правила-відстані для оповіщувачів, обидва «треба перевірити» (переведення
  -- з рівня звуку не підтверджено, BIM-124/BIM-169), value_kind — крок сітки.
  select count(*) into n from public.rules
  where rule_id in ('SOUNDER_PLACEMENT_GENERAL', 'SOUNDER_PLACEMENT_SLEEPING_ROOM')
    and device_type = 'sounder'
    and value_kind = 'max_grid_spacing_m'
    and verification_status = 'needs_review';
  if n <> 2 then
    raise exception 'expected 2 needs_review sounder placement rules, found %', n;
  end if;
  -- Окреме правило саме для спальних приміщень (критерій приймання №2).
  if not exists (
    select 1 from public.rules
    where rule_id = 'SOUNDER_PLACEMENT_SLEEPING_ROOM'
      and room_types @> array['sleeping_room']
  ) then
    raise exception 'sleeping-room sounder rule must target sleeping_room';
  end if;
  -- Вимоги до рівня звуку (дБА) з міграції 005 лишаються окремими правилами.
  if (select count(*) from public.rules
      where device_type = 'sounder' and value_kind = 'min_sound_level_dba') <> 2 then
    raise exception 'the two dBA sounder level rules must remain';
  end if;
end
$$;

-- ── BIM-221: правила теплових сповіщувачів за типом приміщення (кухня) ───────
do $$
declare
  n integer;
begin
  select count(*) into n from public.rules
  where rule_id in (
    'KITCHEN_HEAT_GRID_H_3_5', 'KITCHEN_HEAT_WALL_H_3_5',
    'KITCHEN_HEAT_GRID_H_3_5_6', 'KITCHEN_HEAT_WALL_H_3_5_6')
    and device_type = 'heat_detector'
    and room_types @> array['kitchen']
    and verification_status = 'needs_review';
  if n <> 4 then
    raise exception 'expected 4 needs_review kitchen heat rules, found %', n;
  end if;
  if not exists (
    select 1 from public.rules
    where rule_id = 'KITCHEN_HEAT_GRID_H_3_5'
      and device_type = 'heat_detector'
      and value_kind = 'max_grid_spacing_m'
      and room_types @> array['kitchen']
  ) then
    raise exception 'kitchen must have a heat-detector grid rule';
  end if;
end
$$;
