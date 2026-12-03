-- BIM-221: правила розміщення за ТИПОМ ПРИМІЩЕННЯ.
--
-- Норми залежать від призначення приміщення (фідбек замовника 18.11). Механізм
-- вибору правила за типом приміщення вже є (BIM-73: rules.room_types + device_type,
-- select_rule_for_room), а більшість значень уже в каталозі:
--   * димові сповіщувачі за висотою — міграції 005/009 (room_types = {} = будь-який
--     тип), значення збігаються з даними BIM-256 для офісів, коридорів, спалень,
--     складів тощо;
--   * теплові сповіщувачі за висотою — міграція 009 (room_types = {}).
--
-- За зіркою Дениса (BIM-256) єдиний тип приміщення, що ЗМІНЮЄ тип приладу, — КУХНЯ:
-- точковий ТЕПЛОВИЙ сповіщувач замість димового. Нижче — правила теплового детектора,
-- прив'язані саме до кухні (room_types = {'kitchen'}). Наявність правила heat_detector
-- із типом приміщення в room_types — це і є сигнал «для цього типу — тепловий»
-- (див. detector_device_type_for_room). Решта типів лишаються на димовому за
-- загальними правилами.
--
-- Значення (висота ≤ 3,5 м: площа 25 м², крок 5,0 м, до стіни 2,5 м; висота 3,5–6,0 м:
-- площа 20 м², крок 4,5 м, до стіни 2,0 м) — з таблиці BIM-256 (ДБН В.2.5-56:2014,
-- Додаток Б, Табл. Б.2). СТАТУС needs_review: Денис зазначив, що критерій вибору саме
-- теплового замість димового для кухонь і точний пункт ДБН/ДСТУ ще треба підтвердити.
-- Значення — ДАНІ: їх можна змінити в таблиці rules без зміни коду.

insert into public.rules (
  rule_id, name, device_type, document, clause, conditions,
  threshold, value, value_kind, room_types, min_height_m, max_height_m,
  source_url, status, verification_status
)
values
('KITCHEN_HEAT_GRID_H_3_5',
 'Крок сітки теплових сповіщувачів у кухнях, висота до 3,5 м',
 'heat_detector', 'ДБН В.2.5-56:2014', 'Додаток Б, таблиця Б.2, п. Б.1.4',
 '{"max_protected_area_m2": 25,
   "needs_review_note": "Вибір теплового замість димового для кухонь і точний пункт ДБН/ДСТУ — треба перевірити (BIM-256/BIM-234)"}'::jsonb,
 5.0, 5.0, 'max_grid_spacing_m', array['kitchen'], null, 3.5,
 'https://uas.gov.ua/national-fund-of-regulatory-documents/', 'needs_review', 'needs_review'),
('KITCHEN_HEAT_WALL_H_3_5',
 'Відстань від теплового сповіщувача до стіни в кухнях, висота до 3,5 м',
 'heat_detector', 'ДБН В.2.5-56:2014', 'Додаток Б, таблиця Б.2',
 '{"min_wall_clearance_m": 0.5}'::jsonb,
 2.5, 2.5, 'max_wall_distance_m', array['kitchen'], null, 3.5,
 'https://uas.gov.ua/national-fund-of-regulatory-documents/', 'needs_review', 'needs_review'),
('KITCHEN_HEAT_GRID_H_3_5_6',
 'Крок сітки теплових сповіщувачів у кухнях, висота 3,5–6,0 м',
 'heat_detector', 'ДБН В.2.5-56:2014', 'Додаток Б, таблиця Б.2, п. Б.1.4',
 '{"max_protected_area_m2": 20,
   "needs_review_note": "Вибір теплового замість димового для кухонь — треба перевірити (BIM-256/BIM-234)"}'::jsonb,
 4.5, 4.5, 'max_grid_spacing_m', array['kitchen'], 3.5, 6.0,
 'https://uas.gov.ua/national-fund-of-regulatory-documents/', 'needs_review', 'needs_review'),
('KITCHEN_HEAT_WALL_H_3_5_6',
 'Відстань від теплового сповіщувача до стіни в кухнях, висота 3,5–6,0 м',
 'heat_detector', 'ДБН В.2.5-56:2014', 'Додаток Б, таблиця Б.2',
 '{"min_wall_clearance_m": 0.5}'::jsonb,
 2.0, 2.0, 'max_wall_distance_m', array['kitchen'], 3.5, 6.0,
 'https://uas.gov.ua/national-fund-of-regulatory-documents/', 'needs_review', 'needs_review')
on conflict (rule_id) do nothing;
