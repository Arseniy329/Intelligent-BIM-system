alter table public.rules
  
  add column if not exists rule_id text,
  add column if not exists device_type text,
  add column if not exists value numeric,
  add column if not exists value_kind text,
  add column if not exists room_types text[] not null default '{}',
  add column if not exists min_height_m numeric,
  add column if not exists max_height_m numeric,
  add column if not exists source_url text,
  add column if not exists verification_status text not null default 'needs_review',
  add column if not exists status text not null default 'needs_review';

-- Для старих записів це технічні коди, не номери пунктів нормативів.
update public.rules
set rule_id = 'LEGACY-' || id::text
where rule_id is null;

update public.rules
set threshold = coalesce(threshold, 9)
where threshold is null;

update public.rules
set value = threshold
where value is null;

alter table public.rules
  alter column rule_id set not null,
  alter column value set not null;

alter table public.rules
  alter column threshold drop default;

create unique index if not exists rules_rule_id_uidx
  on public.rules (rule_id);

create index if not exists rules_device_type_idx
  on public.rules (device_type);

create or replace function public.sync_rule_value_and_threshold()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if new.value is null then
      new.value := new.threshold;
    end if;
    if new.threshold is null then
      new.threshold := new.value;
    end if;
  elsif new.value is distinct from old.value
        and new.threshold is not distinct from old.threshold then
    new.threshold := new.value;
  elsif new.threshold is distinct from old.threshold
        and new.value is not distinct from old.value then
    new.value := new.threshold;
  end if;

  return new;
end;
$$;

drop trigger if exists sync_rule_value_and_threshold on public.rules;

create trigger sync_rule_value_and_threshold
before insert or update of value, threshold on public.rules
for each row
execute function public.sync_rule_value_and_threshold();

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'rules_device_type_check'
  ) then
    alter table public.rules
      add constraint rules_device_type_check
      check (
        device_type is null
        or device_type in (
          'smoke_detector',
          'heat_detector',
          'sounder',
          'manual_call_point'
        )
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'rules_verification_status_check'
  ) then
    alter table public.rules
      add constraint rules_verification_status_check
      check (verification_status in ('verified', 'needs_review'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rules_value_kind_check'
  ) then
    alter table public.rules
      add constraint rules_value_kind_check
      check (
        value_kind is null
        or value_kind in (
          'max_grid_spacing_m',
          'max_protected_area_m2',
          'max_wall_distance_m',
          'min_wall_clearance_m',
          'min_sound_level_dba'
        )
      );
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rules_positive_value_check'
  ) then
    alter table public.rules
      add constraint rules_positive_value_check check (value > 0);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rules_height_range_check'
  ) then
    alter table public.rules
      add constraint rules_height_range_check
      check (
        min_height_m is null
        or max_height_m is null
        or min_height_m <= max_height_m
      );
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'rules_verified_source_check'
  ) then
    alter table public.rules
      add constraint rules_verified_source_check
      check (
        verification_status <> 'verified'
        or (
          nullif(trim(clause), '') is not null
          and nullif(trim(source_url), '') is not null
        )
      );
  end if;
end $$;

-- BIM-298: дані правил винесено з міграцій у окремий файл даних
-- supabase/data/rules.csv; імпорт — через POST /api/v1/rules/import
-- (лише адміністратор). Міграції більше не містять даних норм.
