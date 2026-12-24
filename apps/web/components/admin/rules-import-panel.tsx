"use client";

import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  Upload,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useImportRulesMutation } from "@/hooks/useAdminRules";
import {
  getRulesImportErrorMessage,
  type RuleImportResponse,
} from "@/lib/api/rules";
import { cn } from "@/lib/utils";

const EXPECTED_CSV_COLUMNS =
  "rule_id, name, device_type, document, clause, conditions, value, value_kind, room_types, min_height_m, max_height_m, source_url, status, verification_status";

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} Б`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} КБ`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

function validateSelectedCsvFile(file: File): string | null {
  if (!file.name.toLowerCase().endsWith(".csv")) {
    return "Оберіть файл у форматі CSV (.csv).";
  }
  if (file.size === 0) {
    return "Обраний файл порожній. Оберіть CSV-файл із даними правил.";
  }
  return null;
}

export function RulesImportPanel() {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<RuleImportResponse | null>(
    null,
  );
  const [requestError, setRequestError] = useState<string | null>(null);

  const importMutation = useImportRulesMutation({
    onSuccess: (result) => {
      setImportResult(result);
      setRequestError(null);
      setClientError(null);
    },
    onError: (error) => {
      setRequestError(getRulesImportErrorMessage(error));
    },
  });

  const handleFileSelection = (file: File | null) => {
    setImportResult(null);
    setRequestError(null);
    if (!file) {
      setSelectedFile(null);
      setClientError(null);
      return;
    }

    const validationError = validateSelectedCsvFile(file);
    if (validationError) {
      setSelectedFile(null);
      setClientError(validationError);
      if (inputRef.current) {
        inputRef.current.value = "";
      }
      return;
    }

    setClientError(null);
    setSelectedFile(file);
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    handleFileSelection(event.target.files?.[0] ?? null);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (importMutation.isPending) {
      return;
    }
    const droppedFile = event.dataTransfer.files?.[0] ?? null;
    handleFileSelection(droppedFile);
  };

  const handleClearFile = () => {
    setSelectedFile(null);
    setClientError(null);
    setRequestError(null);
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  };

  const handleSubmit = () => {
    if (!selectedFile) {
      setClientError("Спершу оберіть CSV-файл правил.");
      return;
    }
    const validationError = validateSelectedCsvFile(selectedFile);
    if (validationError) {
      setClientError(validationError);
      return;
    }
    setClientError(null);
    setRequestError(null);
    setImportResult(null);
    importMutation.mutate(selectedFile);
  };

  const isPartialImport =
    importResult !== null &&
    importResult.imported > 0 &&
    importResult.failed > 0;
  const isFullFailure =
    importResult !== null &&
    importResult.imported === 0 &&
    importResult.failed > 0;
  const isFullSuccess =
    importResult !== null &&
    importResult.imported > 0 &&
    importResult.failed === 0;

  return (
    <section
      aria-labelledby="rules-import-heading"
      className="rounded-[var(--bim-radius-xl)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] p-5 shadow-[var(--bim-shadow-sm)] sm:p-6"
    >
      <div className="space-y-1">
        <h2
          id="rules-import-heading"
          className="text-lg font-semibold text-[var(--bim-color-text-primary)]"
        >
          Імпорт правил із CSV-файлу
        </h2>
        <p className="text-xs text-[var(--bim-color-text-secondary)] sm:text-sm">
          Завантажте файл у кодуванні UTF-8 у форматі{" "}
          <code className="rounded bg-[var(--bim-color-surface-subtle)] px-1 py-0.5 font-mono text-xs text-[var(--bim-color-text-primary)]">
            supabase/data/rules.csv
          </code>
          . Валідні рядки оновлюються або додаються за{" "}
          <code className="rounded bg-[var(--bim-color-surface-subtle)] px-1 py-0.5 font-mono text-xs text-[var(--bim-color-text-primary)]">
            rule_id
          </code>
          , некоректні рядки пропускаються й показуються в таблиці помилок.
        </p>
      </div>

      {/* Dropzone & file input */}
      <div
        data-testid="rules-csv-dropzone"
        onDragOver={(event) => {
          event.preventDefault();
          if (!importMutation.isPending) {
            setIsDragging(true);
          }
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={cn(
          "mt-4 flex flex-col items-center justify-center gap-3 rounded-[var(--bim-radius-lg)] border border-dashed p-6 text-center transition-colors",
          isDragging
            ? "border-[var(--bim-color-brand-primary)] bg-[var(--bim-color-brand-primary-subtle)]"
            : "border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)]",
        )}
      >
        <input
          ref={inputRef}
          id="rules-csv-file-input"
          type="file"
          accept=".csv,text/csv"
          disabled={importMutation.isPending}
          onChange={handleInputChange}
          aria-label="CSV-файл правил"
          className="sr-only"
        />

        {selectedFile ? (
          <div className="flex w-full max-w-lg flex-wrap items-center justify-between gap-3 rounded-[var(--bim-radius-md)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] px-4 py-3 text-left">
            <div className="flex min-w-0 items-center gap-3">
              <FileSpreadsheet
                className="size-5 shrink-0 text-[var(--bim-color-brand-primary)]"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-[var(--bim-color-text-primary)]">
                  {selectedFile.name}
                </p>
                <p className="text-xs text-[var(--bim-color-text-secondary)]">
                  {formatFileSize(selectedFile.size)}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={importMutation.isPending}
              onClick={handleClearFile}
              aria-label="Прибрати обраний файл"
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        ) : (
          <>
            <Upload
              className="size-7 text-[var(--bim-color-text-secondary)]"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <p className="text-sm font-medium text-[var(--bim-color-text-primary)]">
                Перетягніть CSV-файл сюди або оберіть на комп’ютері
              </p>
              <p className="text-xs text-[var(--bim-color-text-secondary)]">
                Підтримується лише формат .csv (UTF-8)
              </p>
            </div>
          </>
        )}

        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant={selectedFile ? "outline" : "default"}
            size="sm"
            disabled={importMutation.isPending}
            onClick={() => inputRef.current?.click()}
          >
            {selectedFile ? "Обрати інший файл" : "Обрати CSV-файл"}
          </Button>

          <Button
            type="button"
            size="sm"
            disabled={!selectedFile || importMutation.isPending}
            onClick={handleSubmit}
            data-testid="import-rules-submit"
          >
            {importMutation.isPending ? (
              <>
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                <span>Імпорт правил…</span>
              </>
            ) : (
              <>
                <Upload className="size-4" aria-hidden="true" />
                <span>Імпортувати правила</span>
              </>
            )}
          </Button>
        </div>
      </div>

      {/* Format reference */}
      <details className="mt-3 text-xs text-[var(--bim-color-text-secondary)]">
        <summary className="cursor-pointer font-medium text-[var(--bim-color-text-primary)] hover:underline">
          Очікувані колонки CSV-файлу
        </summary>
        <div className="mt-2 space-y-1 rounded-[var(--bim-radius-md)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)] p-3">
          <p className="font-mono text-[11px] break-words text-[var(--bim-color-text-primary)]">
            {EXPECTED_CSV_COLUMNS}
          </p>
          <p>
            Кілька типів приміщень у колонці{" "}
            <code className="font-mono">room_types</code> розділяйте крапкою з
            комою (<code className="font-mono">;</code>). Порожнє значення
            означає загальне правило для всіх типів приміщень.
          </p>
        </div>
      </details>

      {/* Client validation error */}
      {clientError && (
        <div
          role="alert"
          className="mt-4 flex items-start gap-2.5 rounded-[var(--bim-radius-md)] border border-[var(--bim-color-semantic-error-border)] bg-[var(--bim-color-semantic-error-bg)] p-3 text-sm text-[var(--bim-color-semantic-error)]"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>{clientError}</span>
        </div>
      )}

      {/* HTTP / network error */}
      {requestError && (
        <div
          role="alert"
          data-testid="rules-import-error"
          className="mt-4 flex items-start gap-2.5 rounded-[var(--bim-radius-md)] border border-[var(--bim-color-semantic-error-border)] bg-[var(--bim-color-semantic-error-bg)] p-3 text-sm text-[var(--bim-color-semantic-error)]"
        >
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <span>{requestError}</span>
        </div>
      )}

      {/* Import result summary & per-row error table */}
      {importResult && (
        <div
          data-testid="rules-import-result"
          className="mt-5 space-y-4"
          aria-live="polite"
        >
          <div
            role={isFullFailure ? "alert" : "status"}
            className={cn(
              "flex flex-col gap-3 rounded-[var(--bim-radius-lg)] border p-4 sm:flex-row sm:items-center sm:justify-between",
              isFullSuccess &&
                "border-[var(--bim-color-semantic-success-border)] bg-[var(--bim-color-semantic-success-bg)] text-[var(--bim-color-semantic-success)]",
              isPartialImport &&
                "border-[var(--bim-color-semantic-warning-border)] bg-[var(--bim-color-semantic-warning-bg)] text-[var(--bim-color-semantic-warning)]",
              isFullFailure &&
                "border-[var(--bim-color-semantic-error-border)] bg-[var(--bim-color-semantic-error-bg)] text-[var(--bim-color-semantic-error)]",
              !isFullSuccess &&
                !isPartialImport &&
                !isFullFailure &&
                "border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)] text-[var(--bim-color-text-secondary)]",
            )}
          >
            <div className="flex items-start gap-2.5">
              {isFullSuccess && (
                <CheckCircle2
                  className="mt-0.5 size-5 shrink-0"
                  aria-hidden="true"
                />
              )}
              {isPartialImport && (
                <AlertTriangle
                  className="mt-0.5 size-5 shrink-0"
                  aria-hidden="true"
                />
              )}
              {isFullFailure && (
                <AlertCircle
                  className="mt-0.5 size-5 shrink-0"
                  aria-hidden="true"
                />
              )}
              <div>
                <p className="text-sm font-semibold">
                  {isFullSuccess && "Імпорт завершено успішно"}
                  {isPartialImport && "Імпорт завершено з помилками в частині рядків"}
                  {isFullFailure && "Жодного правила не імпортовано"}
                  {!isFullSuccess &&
                    !isPartialImport &&
                    !isFullFailure &&
                    "У файлі не знайдено рядків для імпорту"}
                </p>
                <p className="mt-0.5 text-xs text-[var(--bim-color-text-secondary)]">
                  Усього рядків: {importResult.total} · Імпортовано:{" "}
                  {importResult.imported} · Помилок: {importResult.failed}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <Badge variant="secondary">Усього: {importResult.total}</Badge>
              <Badge variant={importResult.imported > 0 ? "success" : "muted"}>
                Додано / оновлено: {importResult.imported}
              </Badge>
              <Badge
                variant={importResult.failed > 0 ? "destructive" : "muted"}
              >
                З помилками: {importResult.failed}
              </Badge>
            </div>
          </div>

          {importResult.errors.length > 0 && (
            <div className="overflow-hidden rounded-[var(--bim-radius-lg)] border border-[var(--bim-color-border-default)]">
              <div className="border-b border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)] px-4 py-2.5">
                <h3 className="text-sm font-semibold text-[var(--bim-color-text-primary)]">
                  Помилки імпорту ({importResult.errors.length})
                </h3>
                <p className="mt-0.5 text-xs text-[var(--bim-color-text-secondary)]">
                  0 — помилка файлу або заголовка; 1 — перший запис даних після
                  заголовка (багаторядкові поля в лапках рахуються як один
                  запис).
                </p>
              </div>
              <Table data-testid="rules-import-errors-table">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-56">
                      Запис даних (без заголовка)
                    </TableHead>
                    <TableHead className="w-56">Код правила</TableHead>
                    <TableHead>Опис помилки</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {importResult.errors.map((err, idx) => (
                    <TableRow key={`${err.row}-${err.rule_id ?? "none"}-${idx}`}>
                      <TableCell className="whitespace-nowrap font-medium text-[var(--bim-color-text-primary)]">
                        {err.row === 0 ? "Файл (заголовок)" : err.row}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-[var(--bim-color-text-secondary)]">
                        {err.rule_id || "—"}
                      </TableCell>
                      <TableCell className="text-sm text-[var(--bim-color-semantic-error)]">
                        {err.messages.length > 0
                          ? err.messages.join("; ")
                          : "Помилка валідації рядка"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
