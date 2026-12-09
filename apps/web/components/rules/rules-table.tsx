"use client";

import { useMemo, useState } from "react";
import { AlertCircle } from "lucide-react";
import type { RoomType } from "@bim/contracts";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Rule } from "@/lib/api/rules";
import { DEFAULT_ROOM_TYPES, getRoomTypeName } from "@/lib/rooms/room-types-api";
import {
  ALL_ROOM_TYPES_FILTER,
  NOT_PROVIDED_ROOM_TYPE_EXPLANATION,
  UNIVERSAL_ROOM_TYPE_FILTER,
  UNIVERSAL_ROOM_TYPE_LABEL,
  filterRulesByRoomType,
  formatRuleRoomTypeScope,
  getRoomTypeFilterOptions,
  groupRulesByRoomType,
  resolveRuleRoomTypeScope,
} from "@/lib/rules/room-type-rules";

const ALL_STATUSES = "__all__";

const STATUS_LABELS: Record<string, string> = {
  verified: "Перевірено",
  needs_verification: "Треба перевірити",
  needs_review: "Треба перевірити",
};

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

function StatusBadge({ status }: { status: string }) {
  if (status === "verified") {
    return <Badge variant="success">Перевірено</Badge>;
  }
  if (status === "needs_verification" || status === "needs_review") {
    return (
      <Badge className="border-[var(--bim-color-semantic-warning-border)] bg-[var(--bim-color-badge-warning-bg)] text-[var(--bim-color-badge-warning-text)]">
        <span aria-hidden="true">?</span><span>Треба перевірити</span>
      </Badge>
    );
  }
  return <Badge variant="muted">{status || "—"}</Badge>;
}

function formatHeight(value: number | null | undefined): string {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return "";
  }
  return String(value);
}

function formatHeightConditions(rule: Rule): string {
  const min = formatHeight(rule.room_height_min);
  const max = formatHeight(rule.room_height_max);

  if (min && max) {
    return `від ${min} до ${max} м`;
  }
  if (max) {
    return `≤ ${max} м`;
  }
  if (min) {
    return `≥ ${min} м`;
  }
  return "—";
}

function formatCheckedAt(value: string | null | undefined): string {
  if (!value) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat("uk-UA").format(date);
}

function RoomTypeScopeBadge({ rule, catalog }: { rule: Rule; catalog: RoomType[] }) {
  const scope = resolveRuleRoomTypeScope(rule, catalog);
  const label = formatRuleRoomTypeScope(rule, catalog);

  if (scope.kind === "general") {
    return (
      <Badge variant="muted" data-slot="rule-room-type-scope" data-scope="universal">
        {UNIVERSAL_ROOM_TYPE_LABEL}
      </Badge>
    );
  }

  if (scope.kind === "not_provided") {
    return (
      <div className="space-y-0.5">
        <Badge
          variant="muted"
          data-slot="rule-room-type-scope"
          data-scope="not_provided"
          className="border-amber-200 bg-amber-50 text-amber-900"
        >
          <span aria-hidden="true">?</span>
          <span>{label}</span>
        </Badge>
        <span className="block text-[11px] text-[var(--bim-color-text-secondary)]">
          {NOT_PROVIDED_ROOM_TYPE_EXPLANATION}
        </span>
      </div>
    );
  }

  return (
    <Badge
      data-slot="rule-room-type-scope"
      data-scope="specific"
      className="border-[var(--bim-color-semantic-info-border)] bg-[var(--bim-color-badge-info-bg)] text-[var(--bim-color-badge-info-text)]"
    >
      {label}
    </Badge>
  );
}

function RuleRowItem({ rule, catalog }: { rule: Rule; catalog: RoomType[] }) {
  return (
    <TableRow data-rule-id={rule.id}>
      <TableCell className="font-medium text-[var(--bim-color-text-primary)]">
        {rule.rule || "—"}
      </TableCell>
      <TableCell>{rule.value || "—"}</TableCell>
      <TableCell>
        <RoomTypeScopeBadge rule={rule} catalog={catalog} />
      </TableCell>
      <TableCell className="text-[var(--bim-color-text-secondary)]">
        {formatHeightConditions(rule)}
      </TableCell>
      <TableCell>{rule.document || "—"}</TableCell>
      <TableCell>{rule.clause || "—"}</TableCell>
      <TableCell>
        {rule.link ? (
          <a
            href={rule.link}
            target="_blank"
            rel="noopener noreferrer"
            className="text-[var(--bim-color-brand-primary)] underline underline-offset-2 hover:opacity-80"
          >
            Відкрити
          </a>
        ) : (
          "—"
        )}
      </TableCell>
      <TableCell>
        <StatusBadge status={rule.status} />
      </TableCell>
      <TableCell className="whitespace-nowrap text-[var(--bim-color-text-secondary)]">
        {formatCheckedAt(rule.checked_at)}
      </TableCell>
    </TableRow>
  );
}

function RulesTableHeaderRow() {
  return (
    <TableHeader>
      <TableRow>
        <TableHead>Правило</TableHead>
        <TableHead>Значення</TableHead>
        <TableHead>Тип приміщення</TableHead>
        <TableHead>Умови висоти</TableHead>
        <TableHead>Документ</TableHead>
        <TableHead>Пункт</TableHead>
        <TableHead>Посилання</TableHead>
        <TableHead>Статус</TableHead>
        <TableHead>Дата перевірки</TableHead>
      </TableRow>
    </TableHeader>
  );
}

export interface RulesTableProps {
  rules: Rule[];
  roomTypes?: RoomType[];
  roomTypeFilter?: string;
  onRoomTypeFilterChange?: (roomType: string) => void;
  defaultGrouped?: boolean;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

export function RulesTable({
  rules,
  roomTypes: propRoomTypes,
  roomTypeFilter: controlledRoomTypeFilter,
  onRoomTypeFilterChange,
  defaultGrouped = false,
  loading = false,
  error = null,
  onRetry,
}: RulesTableProps) {
  const [statusFilter, setStatusFilter] = useState<string>(ALL_STATUSES);
  const [internalRoomTypeFilter, setInternalRoomTypeFilter] = useState<string>(ALL_ROOM_TYPES_FILTER);
  const [groupedByRoomType, setGroupedByRoomType] = useState<boolean>(defaultGrouped);

  const catalog = propRoomTypes && propRoomTypes.length > 0 ? propRoomTypes : DEFAULT_ROOM_TYPES;
  const roomTypeFilter = controlledRoomTypeFilter ?? internalRoomTypeFilter;
  const setRoomTypeFilter = (next: string) => {
    if (controlledRoomTypeFilter === undefined) {
      setInternalRoomTypeFilter(next);
    }
    onRoomTypeFilterChange?.(next);
  };

  const statuses = useMemo(() => {
    const seen = new Set<string>();
    for (const rule of rules) {
      if (rule.status) {
        seen.add(rule.status);
      }
    }
    return Array.from(seen);
  }, [rules]);

  const roomTypeOptions = useMemo(() => {
    const options = getRoomTypeFilterOptions(rules, catalog);
    if (
      roomTypeFilter &&
      roomTypeFilter !== ALL_ROOM_TYPES_FILTER &&
      roomTypeFilter !== UNIVERSAL_ROOM_TYPE_FILTER &&
      !options.some((opt) => opt.code === roomTypeFilter)
    ) {
      return [
        ...options,
        { code: roomTypeFilter, label: getRoomTypeName(roomTypeFilter, catalog) ?? roomTypeFilter },
      ];
    }
    return options;
  }, [rules, catalog, roomTypeFilter]);

  const filteredRules = useMemo(() => {
    const byStatus =
      statusFilter === ALL_STATUSES
        ? rules
        : rules.filter((rule) => rule.status === statusFilter);
    return filterRulesByRoomType(byStatus, roomTypeFilter, catalog);
  }, [rules, statusFilter, roomTypeFilter, catalog]);

  const groupedRules = useMemo(
    () => (groupedByRoomType ? groupRulesByRoomType(filteredRules, catalog) : []),
    [groupedByRoomType, filteredRules, catalog],
  );

  if (loading) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="rounded-[var(--bim-radius-xl)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] p-6 text-center text-sm text-[var(--bim-color-text-secondary)] shadow-[var(--bim-shadow-sm)]"
      >
        Завантаження правил...
      </div>
    );
  }

  if (error) {
    return (
      <div
        role="alert"
        className="rounded-[var(--bim-radius-xl)] border border-[var(--bim-color-semantic-error-border)] bg-[var(--bim-color-semantic-error-bg)] p-6 text-center text-[var(--bim-color-semantic-error)] shadow-[var(--bim-shadow-sm)]"
      >
        <AlertCircle className="mx-auto size-7" aria-hidden="true" />
        <p className="mt-2 text-sm">{error}</p>
        {onRetry && (
          <Button
            variant="outline"
            size="sm"
            onClick={onRetry}
            className="mt-4"
          >
            Повторити
          </Button>
        )}
      </div>
    );
  }

  const isSpecificRoomTypeSelected =
    roomTypeFilter !== ALL_ROOM_TYPES_FILTER && roomTypeFilter !== UNIVERSAL_ROOM_TYPE_FILTER;

  return (
    <div className="rounded-[var(--bim-radius-xl)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] shadow-[var(--bim-shadow-sm)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--bim-color-border-default)] p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-[var(--bim-color-text-primary)]">
              Тип приміщення
            </span>
            <Select value={roomTypeFilter} onValueChange={setRoomTypeFilter}>
              <SelectTrigger
                aria-label="Фільтр правил за типом приміщення"
                className="w-full sm:w-64"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_ROOM_TYPES_FILTER}>Усі типи приміщень</SelectItem>
                <SelectItem value={UNIVERSAL_ROOM_TYPE_FILTER}>Лише загальні (усі типи)</SelectItem>
                {roomTypeOptions.map((option) => (
                  <SelectItem key={option.code} value={option.code}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-[var(--bim-color-text-primary)]">
              Фільтр за статусом
            </span>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger
                aria-label="Фільтр правил за статусом"
                className="w-full sm:w-52"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_STATUSES}>Усі</SelectItem>
                {statuses.map((status) => (
                  <SelectItem key={status} value={status}>
                    {statusLabel(status)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <Button
          type="button"
          variant={groupedByRoomType ? "default" : "outline"}
          size="sm"
          aria-pressed={groupedByRoomType}
          onClick={() => setGroupedByRoomType((prev) => !prev)}
        >
          Групувати за типом приміщення
        </Button>
      </div>

      {isSpecificRoomTypeSelected && filteredRules.length > 0 && (
        <div
          data-slot="room-type-filter-hint"
          className="border-b border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)] px-4 py-2 text-xs text-[var(--bim-color-text-secondary)]"
        >
          Показано правила для обраного типу приміщення (спершу спецвимоги, далі загальні правила).
        </div>
      )}

      {filteredRules.length === 0 ? (
        <p className="p-6 text-center text-sm text-[var(--bim-color-text-secondary)]">
          Немає правил за обраними фільтрами
        </p>
      ) : groupedByRoomType ? (
        <div data-slot="rules-grouped-view" className="divide-y divide-[var(--bim-color-border-default)]">
          {groupedRules.map((group) => (
            <section
              key={group.key}
              data-slot="rules-room-type-group"
              data-room-type-group={group.key}
              aria-label={`Правила для типу: ${group.label}`}
            >
              <div className="flex items-center justify-between bg-[var(--bim-color-surface-subtle)] px-4 py-2.5 border-b border-[var(--bim-color-border-default)]">
                <h3 className="text-sm font-semibold text-[var(--bim-color-text-primary)]">
                  {group.label}
                </h3>
                <Badge
                  variant={group.scopeKind === "general" ? "muted" : "default"}
                  className={
                    group.scopeKind === "specific"
                      ? "border-[var(--bim-color-semantic-info-border)] bg-[var(--bim-color-badge-info-bg)] text-[var(--bim-color-badge-info-text)]"
                      : group.scopeKind === "not_provided"
                        ? "border-amber-200 bg-amber-50 text-amber-900"
                        : undefined
                  }
                >
                  {group.rules.length}
                </Badge>
              </div>
              <Table className="min-w-[1040px]">
                <RulesTableHeaderRow />
                <TableBody>
                  {group.rules.map((rule) => (
                    <RuleRowItem key={`${group.key}:${rule.id}`} rule={rule} catalog={catalog} />
                  ))}
                </TableBody>
              </Table>
            </section>
          ))}
        </div>
      ) : (
        <Table className="min-w-[1040px]">
          <RulesTableHeaderRow />
          <TableBody>
            {filteredRules.map((rule) => (
              <RuleRowItem key={rule.id} rule={rule} catalog={catalog} />
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}
