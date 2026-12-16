-- BIM-297 (крок 2 / contract): видалити легасі-колонку drawings.file_path.
--
-- ЗАПУСКАТИ ЛИШЕ ПІСЛЯ того, як код без запису file_path (create_drawing, цей самий
-- PR) викатано на ВСІ інстанси API. Інакше створення креслення зламається.
-- Тому файл лежить у _pending/ і НЕ потрапляє в автоматичний прогін міграцій
-- (check_migrations.sh бере supabase/migrations/*.sql). Наступним PR після деплою
-- перемістити його в supabase/migrations/.
--
-- Запобіжник: не видаляємо, якщо є рядки, де file_path не збігається зі
-- storage_path (машинна перевірка рівності значень перед видаленням, а не
-- покладання на знімок).
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'drawings'
      and column_name = 'file_path'
  ) then
    if exists (
      select 1 from public.drawings
      where file_path is not null and file_path is distinct from storage_path
    ) then
      raise exception
        'drawings.file_path має рядки, що не збігаються зі storage_path — видалення скасовано';
    end if;
    alter table public.drawings drop column file_path;
  end if;
end
$$;
