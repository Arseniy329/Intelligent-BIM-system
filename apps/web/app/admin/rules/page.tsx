"use client";

import { FileSpreadsheet } from "lucide-react";
import { RulesImportPanel } from "@/components/admin/rules-import-panel";
import { RulesTable } from "@/components/rules/rules-table";
import { EmptyState } from "@/components/ui/empty-state";
import { useRulesQuery } from "@/hooks/useAdminRules";

function getRulesErrorMessage(loadError: unknown): string {
  return loadError instanceof Error && loadError.message
    ? loadError.message
    : "Не вдалося завантажити каталог правил. Спробуйте ще раз.";
}

export default function AdminRulesPage() {
  const { data: rules = [], isLoading, error, refetch } = useRulesQuery();

  return (
    <div className="space-y-6">
      {/* Top Action Bar */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-[var(--bim-color-text-primary)]">
            Норми й правила
          </h2>
          <p className="mt-1 text-xs text-[var(--bim-color-text-secondary)] sm:text-sm">
            Імпорт каталогу правил із CSV-файлу та перегляд поточних правил
            (лише читання)
          </p>
        </div>

        <div className="inline-flex w-fit items-center gap-2 rounded-[var(--bim-radius-md)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)] px-3 py-1.5 text-xs text-[var(--bim-color-text-secondary)]">
          <FileSpreadsheet
            className="size-3.5 text-[var(--bim-color-brand-primary)]"
            aria-hidden="true"
          />
          <span>
            {isLoading ? "Завантаження…" : `Всього правил: ${rules.length}`}
          </span>
        </div>
      </div>

      {/* CSV Upload, Result Summary & Per-Row Errors */}
      <RulesImportPanel />

      {/* Current Rules List (Strictly Read-Only) */}
      <section aria-labelledby="current-rules-heading" className="space-y-3">
        <div>
          <h2
            id="current-rules-heading"
            className="text-lg font-semibold text-[var(--bim-color-text-primary)]"
          >
            Поточні правила
          </h2>
          <p className="text-xs text-[var(--bim-color-text-secondary)] sm:text-sm">
            Перегляд чинного каталогу правил у БД без можливості редагування чи
            видалення.
          </p>
        </div>

        {!isLoading && !error && rules.length === 0 ? (
          <EmptyState
            title="Каталог правил порожній"
            description="Завантажте CSV-файл правил вище, щоб додати норми до системи."
          />
        ) : (
          <RulesTable
            rules={rules}
            loading={isLoading}
            error={error ? getRulesErrorMessage(error) : null}
            onRetry={() => refetch()}
          />
        )}
      </section>
    </div>
  );
}
