-- Вставка в auth.users спрацьовує тригером handle_new_user, який сам створює
-- profile. Тому профіль доводимо через upsert (а не чистий insert).
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'legacy@example.com');
insert into public.profiles (id, email, role, is_active) values
  ('11111111-1111-1111-1111-111111111111', 'legacy@example.com', 'engineer', true)
on conflict (id) do update set role = excluded.role, is_active = excluded.is_active;
insert into public.drawings (id, owner_id, original_file_name, storage_path, file_path, units, status)
values ('22222222-2222-2222-2222-222222222222',
        '11111111-1111-1111-1111-111111111111', 'legacy.dxf',
        '11111111/legacy/legacy.dxf', '11111111/legacy/legacy.dxf', 'mm', 'uploaded');
-- Правило з явним uuid id (devices.rule_id → rules.id). Прилад нижче на нього
-- посилається, щоб тест бачив поведінку FK devices.rule_id при видаленні правила.
insert into public.rules (id, rule_id, name, device_type, value, value_kind, document, clause, source_url, verification_status)
values ('44444444-4444-4444-4444-444444444444', 'LEGACY_SMOKE', 'legacy smoke',
        'smoke_detector', 9, 'max_grid_spacing_m', 'ДБН', 'п.1', 'https://x', 'needs_review');
insert into public.devices (id, drawing_id, rule_id, type, x, y)
values ('33333333-3333-3333-3333-333333333333',
        '22222222-2222-2222-2222-222222222222',
        '44444444-4444-4444-4444-444444444444', 'smoke_detector', 1, 1);
insert into public.results (drawing_id, output_file_path)
values ('22222222-2222-2222-2222-222222222222', 'out.dxf');
