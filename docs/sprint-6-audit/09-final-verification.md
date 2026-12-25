# Фінальна перевірка · 25 грудня 2026

|Перевірка|Етап 0|Етап 1|
|---|---|---|
|npm run lint, npm run typecheck|Успіх|Успіх для обох команд|
|npm run test · web|528|553 успішних у 45 файлах, +25|
|npm run test · contracts|94|94 успішних у 2 файлах|
|npm run build|Успіх|Успіх, тимчасові сторінки відсутні в збірці|
|API unittest|532 успіхи, 3 падіння, 3 пропуски|Ті самі результати з 538 тестів|
|API BIM-300|10/10|10/10|
|Ruff, mypy|Успіх|Успіх, mypy перевірив 55 файлів|
|Playwright|1 успіх, 1 пропуск|Клік по маркерах пройшов. main-user-flow пропущено без тестового оточення Supabase|
|git diff --check|Чисто|Чисто щодо 75b24dd|

## Нестабільність web

На Windows з 20 доступними потоками одночасно з lint і typecheck отримано 549/553. Окремий запуск теж дав 549/553. Обидва рази три тести вийшли за 5 с і в drawing-workspace кнопка масштабу не встигла активуватися. Частина назв змінилась між запусками. Три процеси Vitest дали 553/553. У eae8264 для Windows встановлено maxWorkers 3 у apps/web/vitest.config.ts. Звичайний npm run test після зміни також пройшов. Таймаути, ізоляцію та очікування не послаблювали. Це свідчить про вплив конкуренції за ресурси, точну причину першого падіння етапу 0 не встановлено.

## Три падіння API

У test_placement_rejection_pipeline.py відтворено test_mixed_clean_and_rejected_rooms_isolate_rejection, test_negative_max_wall_violation_propagates_through_all_layers і test_positive_clean_candidate_persists_and_exports_dxf. Вони вже були на базі. Змін у backend немає.

У Windows тестовий _parse_dxf_inserts_by_layer читає байти через io.StringIO з типовою обробкою нових рядків. На тому самому синтетичному експорті ezdxf.read таким шляхом не знайшов INSERT. Через ezdxf.readfile та StringIO з newline=None видно SYS_FIRE_SENSORS і SYS_FIRE_SOUNDERS. В окремому процесі нормалізовано тільки CRLF на вході цього тестового читача. Замість 2/5 пройшло 5/5. Це діагностика, офіційний результат лишається 532/3/3. Рекомендація авторам #86 — перевірити newline=None на LF та CRLF під Windows і Linux, зберегти перевірки шарів, координат і відхилень.

## Браузер і відтворення

У Chromium з локальним Next перевірено 62 МБ, адаптивний вигляд, ручний запуск, нуль кімнат, помилку та успіх демонстрації, друк, шари, ПКП і частковий результат. Окремий повтор після останніх правок змоделював HTTP 504 через адаптер. Enter, повернення фокуса й відсутність дубля та нульового підсумку перевірено двічі, зокрема після reload. Знімок tmp/sprint6/after/504-final.png. Це перевірка клієнта, стан після перезапуску реального сервера не перевірено.

Локальні журнали в tmp/sprint6 — ftest.log, solo.log, limited.log, final.log, final-ts.log, final-lint.log, build.log, api.log, bim300.log, newline.log, e2e.log і last.log. Сценарій вимірювань у 08. Генератор створює simple, empty, unknown, existing, corrupt і perf. Валідні документи перевірено через ezdxf.audit. Граничні байти тестуються синтетичними File окремо від продуктивності.
