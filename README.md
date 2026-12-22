# Інтелектуальна BIM-система

## Власники сервісів

- GitHub repository owner: Arseniy329
- Vercel project owner: arseniy-zagor
- Production region: Frankfurt (`fra1`)

## Структура

```text
apps/
  web/                 Next.js інтерфейс
  api/                 FastAPI: креслення, CAD-парсер і розміщення пристроїв
packages/
  contracts/           JSON Schema, TypeScript-типи та приклади JSON
docs/                   архітектурні й процесні документи
```

## Локальний запуск

```bash
npm install
cp .env.example .env.local
npm run contracts:generate
npm run dev
```

## Перевірки

```bash
npm run lint
npm run typecheck
npm run test
npm run build
```

Такі самі перевірки запускає GitHub Actions для кожного Pull Request і для змін у `main`.

## Середовище

`.env.example` містить лише назви потрібних змінних. Реальні ключі зберігаються локально або в налаштуваннях хостингу й не комітяться.

## Деплой

Інструкція підготовлена в [docs/deployment.md](docs/deployment.md). У цьому локальному варіанті жодного зовнішнього деплою не виконано.

## Фрагмент коду

NEXT_PUBLIC_SUPABASE_URL=[https://qgkxerxiyzpbeczkpbpj.supabase.co](https://qgkxerxiyzpbeczkpbpj.supabase.co)

## Supabase setup

1. Create a Supabase project and enable Email + password authentication.
2. Create a private Storage bucket named `drawings` with a 50 MB file size limit.
3. Set its name in `SUPABASE_STORAGE_BUCKET` in your local/server environment.
4. Run migrations:

   ```bash
   supabase db push
   ```

5. Load the fire-safety rules catalog (BIM-298 — **required**: migrations no longer
   seed norms, and placement/resolver returns nothing on an empty catalog). The
   bootstrap validates `supabase/data/rules.csv` with the same parser as the admin
   import API and emits deterministic SQL:

   ```bash
   PYTHONPATH=apps/api python3 -m src.modules.rules.load_catalog \
     supabase/data/rules.csv | psql "$DATABASE_URL" -v ON_ERROR_STOP=1
   # readiness gate — must print 24:
   psql "$DATABASE_URL" -Atc "select count(*) from public.rules"
   ```

   The bootstrap exits non-zero (and writes nothing) if any row is invalid or the
   catalog is empty, so a release step can gate environment readiness on it.
   Admins can later update the catalog from the site via `POST /api/v1/rules/import`.

## BIM-62 → BIM-63 / Sprint 3

Після upload сторінка `/drawings/[id]` отримує метадані через
`GET /api/v1/drawings/{id}`, відкриває оригінальний DXF у DrawingViewer
і дозволяє скачати його після повторного GET для актуального signed URL.
`NEXT_PUBLIC_API_URL` задає адресу API-сервера. Спільний клієнт використовує
префікс `/api/v1` рівно один раз, зокрема для конфігурації, що вже містить цей префікс.

Обробка креслення виконується у два окремі етапи:

1. `POST /api/v1/drawings/{id}/process` — завантажує DXF зі сховища, парсить контури приміщень
   (шар `FIRE_ROOMS` або геометрія приміщень), визначає масштаб одиниць (`unit_scale_m`),
   зберігає розпізнані приміщення (`rooms`), виходи та проходи (`exits`, `passages`) у базі даних
   і переводить креслення у статус `processing`.
2. `POST /api/v1/drawings/{id}/place` — виконує автоматичне розміщення приладів
   (сповіщувачів, оповіщувачів і ручних сповіщувачів) на основі каталогу правил (`rules`),
   зберігає прилади (`devices`) та звіт розміщення (`placement_report`), генерує результуючий
   DXF-файл із блоками приладів для перегляду й завантаження та запускає аудит зауважень (`findings`).

> Примітка щодо нормативів: частина правил у каталозі має статус `needs_review` (непідтверджені
> або попередні параметри), тому результати автоматичного розміщення не гарантують підтвердженої
> відповідності ДСТУ/ДБН і потребують обов'язкової ручної інженерної перевірки.

Деморежим, межі перевірки та інструкції тестів описані в
[README DrawingViewer/BIM-63](apps/web/components/drawing/README.md#bim-63--інтеграція-bim-47bim-62-29102026).

