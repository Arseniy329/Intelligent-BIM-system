-- Синтетичний «legacy»-стан задеплоєної БД ДО міграції 021 (без prod-даних):
-- відтворює дрейф, який ми бачили на проді. Накочується поверх 001-020.
alter table public.drawings add column if not exists file_path text;
update public.drawings set file_path = storage_path where file_path is null;
alter table public.drawings alter column file_path set not null;
alter table public.drawings drop constraint if exists drawings_storage_path_key;
alter table public.drawings alter column storage_path drop not null;
-- Контрприклад до звірки «за іменем»: ОДНОЙМЕННЕ обмеження, але ВУЖЧЕ —
-- дозволяє 'uploaded', але НЕ 'processing'. Перевірка за conname лишила б його,
-- і API не зміг би виставити 'processing'. 021 має його нормалізувати.
alter table public.drawings drop constraint if exists drawings_status_check;
alter table public.drawings add constraint drawings_status_check
  check (status = any (array['pending','uploaded','processed','error']));
alter table public.drawings alter column created_at drop not null;
alter table public.devices alter column x drop not null;
alter table public.devices alter column y drop not null;
alter table public.devices alter column created_at drop not null;
alter table public.devices alter column id set default gen_random_uuid();
alter table public.devices drop constraint if exists devices_type_check;
alter table public.devices add constraint devices_type_check
  check (type = any (array['smoke_detector','heat_detector','sounder','manual_call_point']));
alter table public.devices drop constraint if exists devices_drawing_id_fkey;
alter table public.devices add constraint devices_drawing_id_fkey
  foreign key (drawing_id) references public.drawings(id);
alter table public.devices drop constraint if exists devices_rule_id_fkey;
alter table public.devices add constraint devices_rule_id_fkey
  foreign key (rule_id) references public.rules(id);
drop index if exists idx_devices_rule_id;
alter table public.rooms alter column id set default gen_random_uuid();
alter table public.results alter column drawing_id drop not null;
alter table public.results drop constraint if exists results_drawing_id_key;
alter table public.results alter column created_at drop not null;
alter table public.profiles alter column created_at drop not null;
alter table public.profiles add column if not exists is_active boolean not null default true;
create index if not exists idx_profiles_is_active on public.profiles (is_active);
create index if not exists idx_profiles_role on public.profiles (role);
alter table public.rules alter column created_at drop not null;
alter table public.rules alter column threshold set default 1.0;
alter table public.rules drop column if exists updated_at;
alter table public.rules drop constraint if exists rules_device_type_check;
alter table public.rules add constraint rules_device_type_check
  check (device_type is null or device_type = any (array['smoke_detector','heat_detector','sounder','manual_call_point']));
alter table public.rules drop constraint if exists rules_threshold_check;
drop index if exists idx_rules_threshold;
