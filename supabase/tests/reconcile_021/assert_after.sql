-- Перевірки ПІСЛЯ застосування 021 до синтетичного legacy-стану.
-- Падають з винятком за першою ж невідповідністю.
do $$
declare n int; v text;
begin
  -- 1) Рядки збережено (нічого не втрачено міграцією).
  select count(*) into n from public.profiles
   where id = '11111111-1111-1111-1111-111111111111';
  if n <> 1 then raise exception 'profile зник після 021'; end if;
  select count(*) into n from public.drawings
   where id = '22222222-2222-2222-2222-222222222222';
  if n <> 1 then raise exception 'drawing зник після 021'; end if;
  select count(*) into n from public.devices
   where id = '33333333-3333-3333-3333-333333333333';
  if n <> 1 then raise exception 'device зник після 021'; end if;
  select count(*) into n from public.rules where rule_id = 'LEGACY_SMOKE';
  if n <> 1 then raise exception 'rule зник після 021'; end if;
  select count(*) into n from public.results
   where drawing_id = '22222222-2222-2222-2222-222222222222';
  if n <> 1 then raise exception 'result зник після 021'; end if;

  -- 2) is_active збережено на наявному рядку.
  select is_active::text into v from public.profiles
   where id = '11111111-1111-1111-1111-111111111111';
  if v <> 'true' then raise exception 'profiles.is_active не true: %', v; end if;

  -- 3) file_path ще є як tombstone і дорівнює storage_path (нічого не дропнуто тут).
  if exists (select 1 from information_schema.columns
             where table_schema='public' and table_name='drawings'
               and column_name='file_path') then
    if exists (select 1 from public.drawings
               where file_path is distinct from storage_path) then
      raise exception 'file_path розійшовся зі storage_path після 021';
    end if;
  end if;

  -- 4) storage_path тепер NOT NULL + UNIQUE.
  if exists (select 1 from information_schema.columns
             where table_schema='public' and table_name='drawings'
               and column_name='storage_path' and is_nullable='YES') then
    raise exception 'storage_path має бути NOT NULL';
  end if;
  if not exists (select 1 from pg_constraint
                 where conname='drawings_storage_path_key'
                   and conrelid='public.drawings'::regclass) then
    raise exception 'немає unique-констрейнта на storage_path';
  end if;

  -- 5) КОНТРАКТ нового коду: insert креслення БЕЗ file_path проходить
  --    (саме такий payload тепер шле create_drawing). Робимо вкладеним блоком,
  --    щоб відкотити тестовий рядок.
  begin
    insert into public.drawings (owner_id, original_file_name, storage_path, units, status)
    values ('11111111-1111-1111-1111-111111111111', 'new.dxf',
            '11111111/new/new.dxf', 'mm', 'uploaded');
  exception when others then
    raise exception 'insert креслення без file_path впав: %', sqlerrm;
  end;
  delete from public.drawings where storage_path = '11111111/new/new.dxf';

  -- 6) facp тепер приймається (у legacy був відсутній в check).
  begin
    insert into public.devices (drawing_id, type, x, y)
    values ('22222222-2222-2222-2222-222222222222', 'facp', 2, 2);
  exception when others then
    raise exception 'insert device type=facp впав: %', sqlerrm;
  end;
  delete from public.devices where drawing_id='22222222-2222-2222-2222-222222222222'
    and type='facp';

  -- 7) rules.updated_at додано.
  if not exists (select 1 from information_schema.columns
                 where table_schema='public' and table_name='rules'
                   and column_name='updated_at') then
    raise exception 'rules.updated_at відсутня після 021';
  end if;

  raise notice 'assert_after: усі перевірки пройдено';
end $$;
