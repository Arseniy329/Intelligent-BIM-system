-- Перевірки ПІСЛЯ застосування 021 до синтетичного legacy-стану.
-- Падають з винятком за першою ж невідповідністю.
do $$
declare
  n int;
  v text;
  rule_delete_rejected boolean;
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

  -- 3) file_path МАЄ існувати після 021 (дроп лише у 022). Якщо колонку випадково
  --    дропнуть у 021, тест МАЄ ВПАСТИ, а не тихо пропустити перевірку (рев'ю).
  if not exists (select 1 from information_schema.columns
                 where table_schema='public' and table_name='drawings'
                   and column_name='file_path') then
    raise exception 'file_path дропнуто у 021 — має лишатися (nullable) до міграції 022';
  end if;
  if exists (select 1 from public.drawings
             where file_path is distinct from storage_path) then
    raise exception 'file_path розійшовся зі storage_path після 021';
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

  -- 5) ОБИДВА контракти застосунку на проміжній схемі працюють: і СТАРИЙ код
  --    (пише file_path), і НОВИЙ (не пише). Поки 022 не застосовано, старий
  --    артефакт теж має проходити — інакше проміжний стан несумісний.
  begin
    insert into public.drawings (owner_id, original_file_name, storage_path, file_path, units, status)
    values ('11111111-1111-1111-1111-111111111111', 'old.dxf',
            '11111111/old/old.dxf', '11111111/old/old.dxf', 'mm', 'uploaded');
  exception when others then
    raise exception 'СТАРИЙ insert (з file_path) впав: %', sqlerrm;
  end;
  delete from public.drawings where storage_path = '11111111/old/old.dxf';

  begin
    insert into public.drawings (owner_id, original_file_name, storage_path, units, status)
    values ('11111111-1111-1111-1111-111111111111', 'new.dxf',
            '11111111/new/new.dxf', 'mm', 'uploaded');
  exception when others then
    raise exception 'НОВИЙ insert (без file_path) впав: %', sqlerrm;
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

  -- 8) FK devices.rule_id — поведінка на ДВОХ пов'язаних рядках (прилад + правило).
  --    Видалення правила, на яке посилається розміщений прилад, МАЄ ВІДХИЛЯТИСЯ
  --    (NO ACTION), а не каскадно видаляти прилади (зміну життєвого циклу правил
  --    винесено в BIM-298). Пробу робимо у під-транзакції, яка відкочується.
  rule_delete_rejected := false;
  begin
    delete from public.rules where id = '44444444-4444-4444-4444-444444444444';
  exception when foreign_key_violation then
    rule_delete_rejected := true;
  end;
  if not rule_delete_rejected then
    raise exception 'видалення правила з пов''язаним приладом НЕ відхилено (rule_id не має бути ON DELETE CASCADE)';
  end if;
  -- прилад і його зв'язок із кресленням збереглися
  select count(*) into n from public.devices
   where id = '33333333-3333-3333-3333-333333333333'
     and drawing_id = '22222222-2222-2222-2222-222222222222'
     and rule_id = '44444444-4444-4444-4444-444444444444';
  if n <> 1 then raise exception 'прилад/зв''язок із кресленням втрачено після проби видалення правила'; end if;
  select count(*) into n from public.rules
   where id = '44444444-4444-4444-4444-444444444444';
  if n <> 1 then raise exception 'правило зникло після відхиленого видалення'; end if;

  -- 9) FK devices.drawing_id — протилежний (легітимний) бік: видалення КРЕСЛЕННЯ
  --    каскадно видаляє його прилади. Пробу форсовано відкочуємо sentinel-винятком.
  begin
    delete from public.drawings where id = '22222222-2222-2222-2222-222222222222';
    if exists (select 1 from public.devices
               where drawing_id = '22222222-2222-2222-2222-222222222222') then
      raise exception 'каскад drawing_id не спрацював: прилади лишилися';
    end if;
    raise exception 'ROLLBACK_PROBE';  -- відкотити пробу, лишивши seed недоторканим
  exception when others then
    if sqlerrm <> 'ROLLBACK_PROBE' then raise; end if;
  end;

  -- 10) drawings_status_check — ПОВЕДІНКА, не лише ім'я. Legacy мав однойменне,
  --     але вужче обмеження (без 'processing'); 021 мусив його нормалізувати.
  --     (а) uploaded -> processing проходить (саме цей перехід робить API обробки).
  begin
    update public.drawings set status = 'processing'
     where id = '22222222-2222-2222-2222-222222222222';
  exception when others then
    raise exception 'перехід uploaded -> processing відхилено: %', sqlerrm;
  end;
  update public.drawings set status = 'uploaded'
   where id = '22222222-2222-2222-2222-222222222222';
  --     (б) недопустимий статус відхиляє САМЕ drawings_status_check (не інший).
  declare
    bad_rejected boolean := false;
    cname text := '';
  begin
    begin
      update public.drawings set status = 'bogus'
       where id = '22222222-2222-2222-2222-222222222222';
    exception when check_violation then
      get stacked diagnostics cname = constraint_name;
      bad_rejected := true;
    end;
    if not bad_rejected then
      raise exception 'недопустимий статус не відхилено drawings_status_check';
    end if;
    if cname <> 'drawings_status_check' then
      raise exception 'недопустимий статус відхилив інший констрейнт: %', cname;
    end if;
  end;

  raise notice 'assert_after: усі перевірки пройдено';
end $$;
