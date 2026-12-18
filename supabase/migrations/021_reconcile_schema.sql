-- BIM-297: звірка міграцій із задеплоєною схемою.
--
-- Задеплоєна БД будувалася рано й правилася руками, тому розійшлася з міграціями
-- в обидва боки. Ця міграція зводить БУДЬ-ЯКУ базу до єдиної цільової схеми, яку
-- таргетить код (storage_path, facp, …):
--   * на ЧИСТІЙ базі (після 001–020) — майже no-op (усі додавання під IF NOT
--     EXISTS/guards), крім навмисної стандартизації дефолту id на gen_random_uuid;
--   * на задеплоєній базі — доводить її до цільової схеми (додає відсутнє,
--     прибирає легасі), безпечно: перевірено, що наявні дані цьому не суперечать
--     (storage_path без NULL/дублів, file_path = storage_path скрізь, status у
--     межах enum, threshold > 0, немає NULL у created_at/x/y/results.drawing_id).
--
-- Поза обсягом (окремо, з ревʼю — доступ-чутливе): стиль RLS-політик (inline у
-- проді vs private.is_admin у міграціях — функційно еквівалентні own-or-admin) і
-- схема розширення uuid-ossp (public у міграціях vs extensions у Supabase —
-- після стандартизації дефолтів розширення схемі більше не потрібне). Дані норм і
-- правил не чіпаємо (це BIM-298).

-- ── drawings: легасі file_path, посилити storage_path, статус ─────────────────
-- file_path — легасі-копія storage_path (у проді file_path = storage_path для
-- всіх рядків); код ЧИТАЄ storage_path. АЛЕ create_drawing() досі ПИСАВ file_path,
-- тож одразу дропнути колонку не можна — зламався б insert (P1 з ревʼю). Робимо
-- expand-contract: тут file_path стає НЕОБОВ'ЯЗКОВОЮ (щоб і старий код, що пише
-- file_path, і новий, що його не пише, працювали). Запис file_path прибрано в
-- create_drawing() цим самим PR. Саме ВИДАЛЕННЯ колонки — окремою міграцією 022
-- (supabase/migrations/_pending/022_drop_drawings_file_path.sql) ПІСЛЯ викатки
-- коду на всі інстанси. Порядок деплою: 021 → код без запису file_path → (потім) 022.
do $$ begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'drawings'
      and column_name = 'file_path'
  ) then
    alter table public.drawings alter column file_path drop not null;
  end if;
end $$;
alter table public.drawings alter column storage_path set not null;
alter table public.drawings alter column created_at set not null;

do $$ begin
  if not exists (select 1 from pg_constraint
                 where conname = 'drawings_storage_path_key'
                   and conrelid = 'public.drawings'::regclass) then
    alter table public.drawings
      add constraint drawings_storage_path_key unique (storage_path);
  end if;
end $$;

-- drawings_status_check: нормалізуємо ВИЗНАЧЕННЯ, а не лише наявність імені.
-- Legacy-БД може мати однойменне, але вужче обмеження (напр., дозволяє 'uploaded',
-- але не 'processing') — тоді перевірка «за іменем» лишила б несумісний стан, і
-- API не зміг би виставити 'processing' під час обробки. Тому БЕЗУМОВНО дропаємо
-- й додаємо канонічне визначення (рев'ю koldovsky). Наявні дані prod йому
-- відповідають (статуси ⊆ набору — перевірено).
alter table public.drawings drop constraint if exists drawings_status_check;
alter table public.drawings add constraint drawings_status_check
  check (status = any (array['pending','uploaded','processing','processed','error']));

-- ── devices: not null, дефолт id, тип facp, каскади, індекс ───────────────────
alter table public.devices alter column x set not null;
alter table public.devices alter column y set not null;
alter table public.devices alter column created_at set not null;
alter table public.devices alter column id set default gen_random_uuid();

-- тип приладу: додати facp (ПКП) — код його вже використовує
alter table public.devices drop constraint if exists devices_type_check;
alter table public.devices add constraint devices_type_check
  check (type = any (array['smoke_detector','heat_detector','sounder','manual_call_point','facp']));

-- drawing_id: ON DELETE CASCADE — видалення креслення видаляє його прилади
-- (легітимно: прилади належать кресленню). У проді каскаду не було.
alter table public.devices drop constraint if exists devices_drawing_id_fkey;
alter table public.devices add constraint devices_drawing_id_fkey
  foreign key (drawing_id) references public.drawings(id) on delete cascade;

-- rule_id: БЕЗ каскаду (NO ACTION) — зберігаємо попередню поведінку: спроба
-- видалити правило каталогу, на яке посилається розміщений прилад, ВІДХИЛЯЄТЬСЯ.
-- Каскад тут видаляв би вже розміщені прилади при видаленні правила — це зміна
-- життєвого циклу правил, рішення по якій ще не погоджене. Винесено в BIM-298
-- (рев'ю koldovsky). Нормалізуємо констрейнт до NO ACTION на будь-якій БД
-- (у проді/clean він міг бути з каскадом або без).
alter table public.devices drop constraint if exists devices_rule_id_fkey;
alter table public.devices add constraint devices_rule_id_fkey
  foreign key (rule_id) references public.rules(id);

create index if not exists idx_devices_rule_id on public.devices using btree (rule_id);

-- ── rooms: стандартизувати дефолт id ──────────────────────────────────────────
alter table public.rooms alter column id set default gen_random_uuid();

-- ── results: not null + унікальність drawing_id ───────────────────────────────
alter table public.results alter column drawing_id set not null;
alter table public.results alter column created_at set not null;
do $$ begin
  if not exists (select 1 from pg_constraint
                 where conname = 'results_drawing_id_key'
                   and conrelid = 'public.results'::regclass) then
    alter table public.results add constraint results_drawing_id_key unique (drawing_id);
  end if;
end $$;

-- ── profiles: ВІДСУТНЄ в міграціях is_active (код його використовує) ───────────
-- Головна причина ретро: код users/router.py робить select/insert/update по
-- is_active (активація/деактивація користувачів адміном), але міграції його НЕ
-- створювали — тому чиста prod-база ламалась. Додаємо колонку й індекси.
alter table public.profiles alter column created_at set not null;
alter table public.profiles add column if not exists is_active boolean not null default true;
create index if not exists idx_profiles_is_active on public.profiles using btree (is_active);
create index if not exists idx_profiles_role on public.profiles using btree (role);

-- ── rules: updated_at, тип facp, межа threshold, прибрати дефолт threshold ─────
alter table public.rules alter column created_at set not null;
alter table public.rules add column if not exists updated_at timestamptz not null default now();
alter table public.rules alter column threshold drop default;

alter table public.rules drop constraint if exists rules_device_type_check;
alter table public.rules add constraint rules_device_type_check
  check (device_type is null or device_type = any (
    array['smoke_detector','heat_detector','sounder','manual_call_point','facp']));

-- rules_threshold_check: той самий патерн — нормалізуємо визначення (drop+add),
-- а не лише наявність імені. Наявні дані: threshold > 0 (перевірено).
alter table public.rules drop constraint if exists rules_threshold_check;
alter table public.rules add constraint rules_threshold_check check (threshold > 0);

create index if not exists idx_rules_threshold on public.rules using btree (threshold);
