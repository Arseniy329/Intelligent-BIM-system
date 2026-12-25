"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { RoomType } from "@bim/contracts";
import {
  planFeaturesApi,
  type RoomZone as PlanRoomZone,
  type ZoneInput,
} from "@/lib/drawing/plan-features-api";
import type { PlacementReport } from "@/lib/drawing/drawing-api";
import type { PlanEditor } from "@/lib/drawing/use-plan-editor";
import { cn } from "@/lib/utils";
import {
  type Room,
  type RoomZone,
  type RoomWithZones,
  MISSING_ZONE_HEIGHT_TEXT,
  isRoomDataComplete,
  isInsufficientDataStatus,
  getRoomRuleStatusAndReason,
  getRoomBlockingReasons,
  pluralizeRooms,
  formatBlockingActions,
} from "@/types/rooms";
import {
  SourceBadge,
  ConfirmationBadge,
  CompletenessBadge,
  RuleStatusBadge,
} from "@/components/rooms/badges";
import { useRoomTypes, getRoomTypeName } from "@/lib/rooms/room-types-api";
import type { Rule } from "@/lib/api/rules";
import {
  HEIGHT_UNVERIFIED_TEXT,
  INSUFFICIENT_DATA_TEXT,
  PRELIMINARY_ZONE_SELECTION_TEXT,
  ZONE_SKIPPED_TEXT,
  isRoomTypeAssigned,
  resolveRulesForRoom,
  resolveRulesForZonedRoom,
} from "@/lib/rules/room-type-rules";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";

export interface RoomsTableProps {
  zoneEditor?: PlanEditor;
  onEditZone?: (zone: PlanRoomZone) => void;
  zones?: PlanRoomZone[];
  rooms: RoomWithZones[];
  roomTypes?: RoomType[];
  rules?: Rule[];
  rulesLoading?: boolean;
  rulesError?: boolean;
  placementReport?: PlacementReport | null;
  selectedRoomId?: string | null;
  hasUnsavedChanges?: boolean;
  onSelectRoom?: (room: Room) => void;
  onNavigateToPlan?: (room: Room) => void;
  onEditRoom?: (room: Room) => void;
  onVerifyRoom?: (room: Room) => void;
  onConfirmRoom?: (room: Room) => void;
  onConfirmAllRooms?: () => void;
  onViewRulesForType?: (roomTypeCode: string) => void;
  onZoneSaved?: (zone: RoomZone, height: number) => void;
  hasError?: boolean;
  errorMessage?: string | null;
  className?: string;
}

function formatHeight(height: number | null | undefined): string | null {
  if (height == null || height <= 0 || !Number.isFinite(height)) {
    return null;
  }
  return `${height.toLocaleString("uk-UA", { minimumFractionDigits: 1, maximumFractionDigits: 2 })} м`;
}

const MISSING_REASON_FALLBACK = "Причина не вказана";

function isValidZoneHeight(
  height: number | null | undefined
): height is number {
  return height != null && height > 0 && height <= 100 && Number.isFinite(height);
}

const INVALID_ZONE_HEIGHT_MESSAGE = "Вкажіть висоту числом, більшим за 0 і не більшим за 100 м.";

function parseZoneHeight(value: string): number | null {
  const normalized = value.trim().replace(",", ".");
  if (!/^\d+(\.\d+)?$/.test(normalized)) return null;
  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 100 ? parsed : null;
}

function RuleResolutionSummary({
  applicableRules,
  specificRuleIds,
  heightUnverifiedRules,
  roomTypeCode,
  scope,
  isPreliminary = false,
  uncoveredRemainderReason = null,
  skippedZonesCount = 0,
  onViewRulesForType,
}: {
  applicableRules: Rule[];
  specificRuleIds: ReadonlySet<string>;
  heightUnverifiedRules: Rule[];
  roomTypeCode: string;
  scope: "room" | "zone";
  isPreliminary?: boolean;
  uncoveredRemainderReason?: string | null;
  skippedZonesCount?: number;
  onViewRulesForType?: (roomTypeCode: string) => void;
}) {
  const hasRules = applicableRules.length > 0 || heightUnverifiedRules.length > 0;
  if (!hasRules && !isPreliminary && !uncoveredRemainderReason && skippedZonesCount === 0) {
    return (
      <span data-slot={`${scope}-rules-empty`} className="text-xs text-slate-500">
        Правил для типу не знайдено
      </span>
    );
  }

  const previewApplicable = applicableRules.slice(0, 2);
  const extraApplicable = applicableRules.length - previewApplicable.length;
  const previewUnverified = heightUnverifiedRules.slice(0, 2);
  const extraUnverified = heightUnverifiedRules.length - previewUnverified.length;
  const totalCount = applicableRules.length + heightUnverifiedRules.length;

  return (
    <div className="space-y-1.5 text-xs">
      {isPreliminary && (
        <p
          data-slot="zone-rules-preliminary-notice"
          title="Геометрія зон та покриття контуру приміщення перевіряються бекендом під час розміщення."
          className="inline-flex items-center rounded border border-slate-200 bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-700"
        >
          {PRELIMINARY_ZONE_SELECTION_TEXT}
        </p>
      )}

      {!hasRules && (
        <span data-slot={`${scope}-rules-empty`} className="block text-xs text-slate-500">
          Правил для типу не знайдено
        </span>
      )}

      {previewApplicable.length > 0 && (
        <div data-slot={`${scope}-applicable-rules`} className="space-y-1">
          <ul className="space-y-1">
            {previewApplicable.map((rule) => {
              const isSpecific = specificRuleIds.has(rule.id);
              const needsReview =
                rule.status === "needs_verification" || rule.status === "needs_review";
              return (
                <li key={rule.id} data-rule-applicability="applicable" className="leading-snug">
                  <div className="flex flex-wrap items-center gap-1">
                    <span
                      className={cn(
                        "inline-flex items-center rounded px-1.5 py-0.25 text-[10px] font-medium",
                        isSpecific
                          ? "bg-sky-50 text-sky-800 border border-sky-200"
                          : "bg-slate-100 text-slate-700 border border-slate-200",
                      )}
                    >
                      {isSpecific ? "Для типу" : "Загальне"}
                    </span>
                    {needsReview && (
                      <span
                        title="Треба перевірити"
                        className="inline-flex items-center rounded bg-amber-50 px-1 text-[10px] font-semibold text-amber-800 border border-amber-200"
                      >
                        ?
                      </span>
                    )}
                    <span
                      className="font-medium text-slate-800 line-clamp-1"
                      title={rule.rule}
                    >
                      {rule.rule}
                    </span>
                  </div>
                  {(rule.document || rule.clause) && (
                    <span className="block text-[11px] text-slate-500">
                      {[rule.document, rule.clause].filter(Boolean).join(" · ")}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
          {!onViewRulesForType && extraApplicable > 0 && (
            <span className="block text-[11px] text-slate-500">+{extraApplicable} ще</span>
          )}
        </div>
      )}

      {previewUnverified.length > 0 && (
        <div data-slot={`${scope}-height-unverified-rules`} className="space-y-1">
          <ul className="space-y-1">
            {previewUnverified.map((rule) => (
              <li
                key={rule.id}
                data-rule-applicability="height_unverified"
                className="leading-snug text-slate-600"
              >
                <div className="flex flex-wrap items-center gap-1">
                  <span
                    data-slot="rule-height-unverified-badge"
                    className="inline-flex items-center rounded border border-amber-200 bg-amber-50 px-1.5 py-0.25 text-[10px] font-medium text-amber-800"
                  >
                    {HEIGHT_UNVERIFIED_TEXT}
                  </span>
                  <span className="line-clamp-1 text-slate-700" title={rule.rule}>
                    {rule.rule}
                  </span>
                </div>
              </li>
            ))}
          </ul>
          {!onViewRulesForType && extraUnverified > 0 && (
            <span className="block text-[11px] text-slate-500">+{extraUnverified} ще</span>
          )}
        </div>
      )}

      {(skippedZonesCount > 0 || uncoveredRemainderReason) && (
        <div
          data-slot="room-last-placement-skips"
          className="space-y-0.5 rounded border border-amber-200 bg-amber-50/70 px-1.5 py-1 text-[11px] text-amber-900"
        >
          <span className="block text-[10px] font-semibold text-amber-900">
            Дані останнього розміщення:
          </span>
          {skippedZonesCount > 0 && (
            <p data-slot="room-skipped-zones-notice">
              Пропущено зон при останньому розміщенні: {skippedZonesCount}
            </p>
          )}
          {uncoveredRemainderReason && (
            <p
              data-slot="room-uncovered-remainder"
              title="Непокрита зонами частина приміщення є окремою пропущеною ціллю без підтвердженої висоти."
            >
              Решта приміщення (пропущено): {uncoveredRemainderReason}
            </p>
          )}
        </div>
      )}

      {onViewRulesForType && hasRules && (
        <button
          type="button"
          onClick={() => onViewRulesForType(roomTypeCode)}
          className="text-[11px] font-semibold text-[var(--bim-color-brand-primary)] hover:underline cursor-pointer"
        >
          Усі правила ({totalCount}) →
        </button>
      )}
    </div>
  );
}

function ZoneHeightInput({
  room,
  zone,
  onSave,
}: {
  room: RoomWithZones;
  zone: RoomZone;
  onSave: (zone: RoomZone, height: number) => void | Promise<unknown>;
}) {
  const toInputValue = React.useCallback(
    (height: number | null | undefined) =>
      isValidZoneHeight(height) ? String(height) : "",
    []
  );
  const [value, setValue] = React.useState(() => toInputValue(zone.height));
  const [error, setError] = React.useState<string | null>(null);
  const saving = React.useRef(false);
  const committed = React.useRef<number | null>(
    isValidZoneHeight(zone.height) ? zone.height : null
  );

  const submit = async (height: number) => {
    if (saving.current) return;
    saving.current = true;
    try {
      await onSave(zone, height);
      committed.current = height;
      setError(null);
    } catch {
      setError("Не вдалося зберегти висоту. Спробуйте ще раз.");
    } finally {
      saving.current = false;
    }
  };

  const commit = () => {
    if (value.trim() === "") {
      setError(null);
      return;
    }

    const parsed = parseZoneHeight(value);
    if (parsed == null) {
      setError(INVALID_ZONE_HEIGHT_MESSAGE);
      return;
    }

    if (parsed === committed.current) {
      setError(null);
      return;
    }

    setError(null);
    void submit(parsed);
  };

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setValue(event.target.value);
    setError(null);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    }
  };

  const showFallback = value.trim() === "";

  return (
    <div className="flex flex-col gap-1">
      <input
        type="number"
        min="0" max="100"
        step="any"
        inputMode="decimal"
        aria-label={`Висота зони ${zone.name} у ${room.name}`}
        aria-invalid={Boolean(error)}
        value={value}
        placeholder="Введіть висоту"
        onChange={handleChange}
        onBlur={commit}
        onKeyDown={handleKeyDown}
        onWheel={(event) => event.currentTarget.blur()}
        className="w-28 rounded-lg border border-slate-300 bg-white p-2 text-sm"
      />
      {showFallback && (
        <span
          data-slot="zone-height-missing"
          data-testid="zone-height-missing"
          className="text-xs text-muted-foreground"
        >
          {MISSING_ZONE_HEIGHT_TEXT}
        </span>
      )}
      {error && (
        <span role="alert" className="text-xs text-red-700">
          {error}
        </span>
      )}
    </div>
  );
}

export function RoomsTable({
  zoneEditor,
  onEditZone,
  zones = [],
  rooms,
  roomTypes: propRoomTypes,
  rules,
  rulesLoading = false,
  rulesError = false,
  placementReport = null,
  selectedRoomId,
  hasUnsavedChanges = false,
  onSelectRoom,
  onNavigateToPlan,
  onEditRoom,
  onVerifyRoom,
  onConfirmRoom,
  onConfirmAllRooms,
  onViewRulesForType,
  onZoneSaved,
  hasError = false,
  errorMessage = null,
  className,
}: RoomsTableProps) {
  const queryClient = useQueryClient();
  const { data: fetchedRoomTypes } = useRoomTypes(propRoomTypes);
  const catalog = propRoomTypes ?? fetchedRoomTypes;
  const roomDataComplete = (room: RoomWithZones) => {
    const roomZones = zones.filter((zone) => zone.roomId === room.id);
    const allZones: { height?: number | null }[] = [
      ...roomZones,
      ...(room.zones ?? []),
    ];
    return allZones.length
      ? Boolean(
          room.roomType &&
            room.roomType !== "unknown" &&
            allZones.every((zone) => isValidZoneHeight(zone.height))
        )
      : isRoomDataComplete(room);
  };

  const handleZoneHeightSave = async (
    zone: RoomZone,
    height: number
  ) => {
    const geometry = zone.polygon;
    const payload: ZoneInput = {
      name: zone.name,
      height,
      ...(Array.isArray(geometry) && geometry.length >= 3
        ? { polygon: geometry }
        : {}),
    };

    await planFeaturesApi.updateZone(zone.id, payload);
    onZoneSaved?.(zone, height);
    void queryClient.invalidateQueries({ queryKey: ["drawing-features"] });
  };

  // Dynamic counts for sub-header
  const total = rooms.length;
  const isEmptyError = Boolean(hasError) && total === 0;
  const unconfirmedCount = rooms.filter(
    (r) => r.isConfirmed === false || r.status === "unconfirmed"
  ).length;
  const incompleteCount = rooms.filter(
    (r) =>
      !roomDataComplete(r) ||
      isInsufficientDataStatus(getRoomRuleStatusAndReason(r).status)
  ).length;

  // Check blocking reasons for the bottom warning banner
  const zonedRoomIds = new Set(zones.map((zone) => zone.roomId));
  const missingTypeCount = rooms.filter((r) => !isRoomTypeAssigned(r.roomType)).length;
  const blockingReasons = getRoomBlockingReasons(rooms, hasUnsavedChanges, zonedRoomIds);
  const hasBlocking = !isEmptyError && blockingReasons.length > 0;

  // Skip outcomes from the last placement report (shown separately as historical
  // last-placement data; because GET does not expose whether placementReport still
  // matches edited room geometry, zoned rule lists are always labeled preliminary).
  const skippedZoneReasons = new Map<string, string>();
  const uncoveredRemainderByRoom = new Map<string, string>();
  for (const target of placementReport?.skippedTargets ?? []) {
    if (target.zoneId) {
      skippedZoneReasons.set(target.zoneId, target.reason);
    } else if (target.roomId && target.scope === "remainder") {
      uncoveredRemainderByRoom.set(target.roomId, target.reason);
    }
  }

  const handleRoomClick = (room: Room) => {
    if (zoneEditor?.blocked) return;
    onSelectRoom?.(room);
    onNavigateToPlan?.(room);
  };

  return (
    <div
      data-slot="rooms-view"
      className={cn("space-y-5 min-w-0 w-full", className)}
    >
      {/* 1. Sub-header Counters & Dynamic Summary matching 02-rooms */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-2xl font-semibold text-[var(--bim-color-text-primary)]">
            Приміщення
          </h2>
          <p
            data-slot="rooms-summary"
            className={cn(
              "text-sm",
              isEmptyError
                ? "text-[var(--bim-color-semantic-error)]"
                : "text-[var(--bim-color-text-secondary)]",
            )}
          >
            {isEmptyError ? (
              "Немає даних"
            ) : (
              <>
                {pluralizeRooms(total)} · {unconfirmedCount} не підтверджено ·{" "}
                {incompleteCount} з неповними даними
              </>
            )}
          </p>
        </div>
        {unconfirmedCount > 0 && onConfirmAllRooms && (
          <button
            type="button"
            disabled={zoneEditor?.blocked}
            onClick={onConfirmAllRooms}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 cursor-pointer self-start sm:self-auto shadow-none"
          >
            <span aria-hidden="true">✓</span>
            <span>Підтвердити всі ({unconfirmedCount})</span>
          </button>
        )}
      </div>

      {/* 2. Rooms Table matching Figma 02-rooms */}
      <div className="rounded-xl border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] shadow-xs overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="bg-[var(--bim-color-surface-subtle)]">
              <TableHead className="w-[20%]">Приміщення</TableHead>
              <TableHead className="w-[15%]">Тип</TableHead>
              <TableHead className="w-[21%]">Правила для типу</TableHead>
              <TableHead className="w-[10%]">Висота</TableHead>
              <TableHead className="w-[10%]">Джерело</TableHead>
              <TableHead className="w-[10%]">Підтвердження</TableHead>
              <TableHead className="w-[8%]">Дані</TableHead>
              <TableHead className="w-[6%] text-right">Дія</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rooms.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={8}
                  className={cn(
                    "h-28 text-center",
                    isEmptyError
                      ? "text-[var(--bim-color-semantic-error)]"
                      : "text-[var(--bim-color-text-secondary)]",
                  )}
                >
                  {isEmptyError ? (
                    <div role="alert" className="space-y-1">
                      <p className="font-medium">Не вдалося отримати приміщення</p>
                      {errorMessage && (
                        <p className="text-xs text-[var(--bim-color-text-secondary)]">
                          {errorMessage}
                        </p>
                      )}
                    </div>
                  ) : (
                    "Приміщень не знайдено."
                  )}
                </TableCell>
              </TableRow>
            ) : (
              rooms.map((room) => {
                const isSelected = selectedRoomId === room.id;
                const isComplete = roomDataComplete(room);
                const isConfirmed = Boolean(room.isConfirmed);
                const typeName = getRoomTypeName(room.roomType, catalog);
                const heightStr = formatHeight(room.height);
                const { status: ruleStatus, reason: ruleReason } =
                  getRoomRuleStatusAndReason(room);
                const isInsufficient = isInsufficientDataStatus(ruleStatus);
                const rawRecord = room as unknown as Record<string, unknown>;
                const hasExplicitRuleData = Boolean(
                  room.ruleStatus ??
                    room.rule_status ??
                    rawRecord.review_status ??
                    rawRecord.reviewStatus
                );
                const showRuleBadge =
                  hasExplicitRuleData || isInsufficient || Boolean(ruleReason);
                const displayReason =
                  ruleReason ??
                  (isInsufficient ? MISSING_REASON_FALLBACK : null);

                return (
                  <React.Fragment key={room.id ?? room.name}><TableRow
                    key={room.id ?? room.name}
                    data-room-id={room.id}
                    data-selected={isSelected}
                    data-rule-status={ruleStatus}
                    className={cn(
                      isInsufficient &&
                        "bg-slate-50/60 text-slate-500 opacity-80",
                      isSelected && "bg-blue-50/50 hover:bg-blue-50/70"
                    )}
                  >
                    {/* Column 1: Приміщення */}
                    <TableCell className="font-medium">
                      <button
                        type="button"
                        onClick={() => handleRoomClick(room)}
                        className="group inline-flex items-center gap-1.5 text-left font-medium text-[var(--bim-color-text-primary)] hover:text-[var(--bim-color-brand-primary)] hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bim-color-border-focus)] cursor-pointer"
                      >
                        <span data-slot="room-name">
                          {room.number ? `${room.number} · ` : ""}
                          {room.name}
                        </span>
                      </button>
                    </TableCell>

                    {/* Column 2: Тип */}
                    <TableCell>
                      {typeName ? (
                        <span className="text-slate-800">{typeName}</span>
                      ) : (
                        <span
                          data-slot="missing-type"
                          className="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200"
                        >
                          Тип не визначено
                        </span>
                      )}
                    </TableCell>

                    {/* Column 3: Правила для типу */}
                    <TableCell>
                      {!isRoomTypeAssigned(room.roomType) ? (
                        <span
                          data-slot="room-rules-insufficient"
                          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700"
                        >
                          <span aria-hidden="true">!</span>
                          <span>{INSUFFICIENT_DATA_TEXT}</span>
                        </span>
                      ) : rulesLoading ? (
                        <span className="text-xs text-slate-500">Завантаження правил…</span>
                      ) : rulesError ? (
                        <span className="text-xs text-amber-800">Не вдалося завантажити правила</span>
                      ) : rules === undefined ? (
                        <span className="text-xs text-slate-500">—</span>
                      ) : (() => {
                        const propRoomZones = zones.filter((z) => z.roomId === room.id);
                        const embeddedRoomZones = (room.zones ?? []).filter(
                          (z) => !propRoomZones.some((pz) => pz.id === z.id),
                        );
                        const allRoomZones = [...propRoomZones, ...embeddedRoomZones];
                        if (allRoomZones.length > 0) {
                          const preliminaryZoneInputs = allRoomZones.map((zone) => ({
                            id: zone.id,
                            name: zone.name,
                            height: zone.height,
                          }));
                          const resolution = resolveRulesForZonedRoom(
                            rules,
                            room.roomType,
                            preliminaryZoneInputs,
                            catalog,
                          );
                          if (resolution.status !== "resolved") {
                            return (
                              <span
                                data-slot="room-rules-insufficient"
                                className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700"
                              >
                                <span aria-hidden="true">!</span>
                                <span>{INSUFFICIENT_DATA_TEXT}</span>
                              </span>
                            );
                          }
                          const historicalSkippedZonesCount = allRoomZones.filter(
                            (zone) =>
                              skippedZoneReasons.has(zone.id) ||
                              ("skipped" in zone && Boolean(zone.skipped)) ||
                              ("skipReason" in zone && Boolean(zone.skipReason?.trim())),
                          ).length;
                          const historicalRemainderReason = room.id
                            ? (uncoveredRemainderByRoom.get(room.id) ?? null)
                            : null;
                          return (
                            <RuleResolutionSummary
                              applicableRules={resolution.applicableRules}
                              specificRuleIds={new Set(resolution.specificRules.map((item) => item.id))}
                              heightUnverifiedRules={resolution.heightUnverifiedRules}
                              roomTypeCode={resolution.roomTypeCode}
                              scope="room"
                              isPreliminary={resolution.isPreliminary}
                              uncoveredRemainderReason={historicalRemainderReason}
                              skippedZonesCount={historicalSkippedZonesCount}
                              onViewRulesForType={onViewRulesForType}
                            />
                          );
                        }
                        const resolution = resolveRulesForRoom(rules, room.roomType, room.height, catalog);
                        if (resolution.status !== "resolved") {
                          return (
                            <span
                              data-slot="room-rules-insufficient"
                              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700"
                            >
                              <span aria-hidden="true">!</span>
                              <span>{INSUFFICIENT_DATA_TEXT}</span>
                            </span>
                          );
                        }
                        return (
                          <RuleResolutionSummary
                            applicableRules={resolution.applicableRules}
                            specificRuleIds={new Set(resolution.specificRules.map((item) => item.id))}
                            heightUnverifiedRules={resolution.heightUnverifiedRules}
                            roomTypeCode={resolution.roomTypeCode}
                            scope="room"
                            onViewRulesForType={onViewRulesForType}
                          />
                        );
                      })()}
                    </TableCell>

                    {/* Column 3: Висота */}
                    <TableCell>
                      {zones.some(zone => zone.roomId === room.id) ? <span>За зонами</span> : heightStr ? (
                        <span className="text-slate-800 font-mono text-xs">
                        {heightStr}
                        </span>
                      ) : (
                        <span
                          data-slot="missing-height"
                          className="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium bg-amber-50 text-amber-800 border border-amber-200"
                        >
                          Не вказано
                        </span>
                      )}
                    </TableCell>

                    {/* Column 4: Джерело */}
                    <TableCell>
                      <SourceBadge source={room.source} />
                    </TableCell>

                    {/* Column 5: Підтвердження */}
                    <TableCell>
                      <ConfirmationBadge isConfirmed={room.isConfirmed} />
                    </TableCell>

                    {/* Column 6: Дані */}
                    <TableCell>
                      {showRuleBadge ? (
                        <RuleStatusBadge
                          status={ruleStatus}
                          reason={displayReason}
                        />
                      ) : zones.some(zone => zone.roomId === room.id) ? (
                        <span className={isComplete ? "text-xs text-emerald-700" : "text-xs text-amber-800"}>
                          {isComplete ? "Висоти зон задано" : "Недостатньо даних зон"}
                        </span>
                      ) : (
                        <CompletenessBadge room={room} />
                      )}
                    </TableCell>

                    {/* Column 7: Дія */}
                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-2.5">
                        {!isConfirmed && onConfirmRoom && (
                          <button
                            type="button"
                            onClick={() => onConfirmRoom(room)}
                            className="text-xs font-semibold text-emerald-700 hover:text-emerald-900 hover:underline cursor-pointer"
                          >
                            Підтвердити
                          </button>
                        )}

                        {onVerifyRoom && (
                          <button
                            type="button"
                            onClick={() => onVerifyRoom(room)}
                            className="text-xs font-semibold text-blue-700 hover:text-blue-900 hover:underline cursor-pointer"
                          >
                            Перевірити
                          </button>
                        )}

                        {/* Direct action based on completeness & confirmation */}
                        {!isComplete ? (
                          <button
                            type="button"
                            onClick={() => onEditRoom?.(room)}
                            className="text-xs font-semibold text-amber-700 hover:text-amber-900 hover:underline cursor-pointer"
                          >
                            Заповнити
                          </button>
                        ) : !isConfirmed ? (
                          <>
                            {onEditRoom && (
                              <button
                                type="button"
                                onClick={() => onEditRoom(room)}
                                className="text-xs font-semibold text-blue-600 hover:text-blue-800 hover:underline cursor-pointer"
                              >
                                Редагувати
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRoomClick(room)}
                              className="text-xs font-semibold text-blue-700 hover:text-blue-900 hover:underline cursor-pointer"
                            >
                              Перевірити
                            </button>
                          </>
                        ) : (
                          <>
                            {onEditRoom && (
                              <button
                                type="button"
                                onClick={() => onEditRoom(room)}
                                className="text-xs font-semibold text-blue-600 hover:text-blue-800 hover:underline cursor-pointer"
                              >
                                Редагувати
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleRoomClick(room)}
                              className="text-xs font-semibold text-slate-600 hover:text-slate-900 hover:underline cursor-pointer"
                            >
                              На плані
                            </button>
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                  {zones.filter(zone => zone.roomId === room.id).map((zone, index) => {
                    const draft = zoneEditor?.draft?.kind === "zone" && zoneEditor.draft.id === zone.id ? zoneEditor.draft : null;
                    const zoneLabel = zone.name || `Зона ${index + 1}`;
                    const zoneSkipReason = skippedZoneReasons.get(zone.id) ?? null;
                    const zoneResolution =
                      rules !== undefined && !rulesLoading && !rulesError
                        ? resolveRulesForRoom(rules, room.roomType, zone.height, catalog)
                        : null;
                    return <TableRow key={`${room.id}:${zone.id}`} data-testid="room-zone-row" data-zone-id={zone.id} aria-label={`Зона ${zoneLabel} приміщення ${room.name}`} className="bg-slate-50/50">
                      <TableCell className="pl-8 text-sm font-medium text-muted-foreground">↳ {zoneLabel}</TableCell>
                      <TableCell><span className="text-xs text-slate-600">Частина {room.name} · {zone.area.toLocaleString("uk-UA")} м²</span></TableCell>
                      <TableCell>
                        {!isRoomTypeAssigned(room.roomType) ? (
                          <span data-slot="zone-rules-insufficient" className="text-xs text-slate-500">
                            {INSUFFICIENT_DATA_TEXT}
                          </span>
                        ) : zoneResolution?.status === "resolved" || zoneSkipReason ? (
                          <div className="space-y-1.5">
                            {zoneResolution && zoneResolution.status === "resolved" && (
                              <RuleResolutionSummary
                                applicableRules={zoneResolution.applicableRules}
                                specificRuleIds={new Set(zoneResolution.specificRules.map((item) => item.id))}
                                heightUnverifiedRules={zoneResolution.heightUnverifiedRules}
                                roomTypeCode={zoneResolution.roomTypeCode}
                                scope="zone"
                              />
                            )}
                            {zoneSkipReason && (
                              <div
                                data-slot="zone-last-placement-skip"
                                className="rounded border border-amber-200 bg-amber-50/70 px-1.5 py-1 text-[11px] text-amber-900"
                              >
                                <span className="block text-[10px] font-semibold">
                                  Дані останнього розміщення: зону пропущено
                                </span>
                                <p className="text-slate-700">{zoneSkipReason}</p>
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </TableCell>
                      <TableCell>
                        {isValidZoneHeight(zone.height) ? (
                          <span data-slot="zone-height-value" className="font-mono text-xs text-slate-800">
                            {formatHeight(zone.height)}
                          </span>
                        ) : (
                          <span data-testid="zone-height-missing" className="text-xs text-muted-foreground">
                            {MISSING_ZONE_HEIGHT_TEXT}
                          </span>
                        )}
                        {draft && <input aria-label={`Висота ${zoneLabel}, м`} type="number" min="0" max="100" step="any" placeholder="Введіть висоту" className="mt-1 w-28 rounded-lg border border-slate-300 bg-white p-2 text-sm" onWheel={event => event.currentTarget.blur()} value={draft.height} disabled={zoneEditor?.busy || zoneEditor?.uncertain} onChange={event => zoneEditor?.setHeight(event.target.value)} />}
                      </TableCell>
                      <TableCell colSpan={3}><span className={!isValidZoneHeight(zone.height) ? "rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800" : "text-xs text-slate-600"}>{!isValidZoneHeight(zone.height) ? "Висоту не задано" : "Висоту задано"}</span></TableCell>
                      <TableCell className="text-right">{draft ? <div className="flex gap-2"><button type="button" disabled={zoneEditor?.busy || zoneEditor?.uncertain} onClick={zoneEditor?.save} className="text-sm text-blue-600">Зберегти</button><button type="button" disabled={zoneEditor?.busy} onClick={zoneEditor?.cancel} className="text-sm text-slate-600">Скасувати</button></div> : <button type="button" disabled={zoneEditor?.blocked} onClick={() => onEditZone?.(zone)} className="text-sm text-blue-600">Змінити</button>}</TableCell>
                    </TableRow>;
                  })}
                  {(room.zones ?? [])
                    .filter(
                      (zone) =>
                        !zones.some((propZone) => propZone.id === zone.id)
                    )
                    .map((zone, index) => {
                      const zoneLabel = zone.name || `Зона ${index + 1}`;
                      const zoneSkipReason =
                        zone.skipReason?.trim() ||
                        skippedZoneReasons.get(zone.id) ||
                        (zone.skipped ? ZONE_SKIPPED_TEXT : null);
                      const zoneResolution =
                        rules !== undefined && !rulesLoading && !rulesError
                          ? resolveRulesForRoom(rules, room.roomType, zone.height, catalog)
                          : null;
                      return (
                      <TableRow
                        key={`${room.id}:${zone.id}`}
                        data-testid="room-zone-row"
                        data-zone-id={zone.id}
                        data-zone-source="room"
                        aria-label={`Зона ${zoneLabel} приміщення ${room.name}`}
                        className="bg-slate-50/50"
                      >
                        <TableCell className="pl-8 text-sm font-medium text-muted-foreground">
                          <span data-slot="zone-name">↳ {zoneLabel}</span>
                        </TableCell>
                        <TableCell>
                          <span className="text-xs text-slate-600">
                            Частина {room.name}
                            {typeof zone.area === "number"
                              ? ` · ${zone.area.toLocaleString("uk-UA")} м²`
                              : ""}
                          </span>
                        </TableCell>
                        <TableCell>
                          {!isRoomTypeAssigned(room.roomType) ? (
                            <span data-slot="zone-rules-insufficient" className="text-xs text-slate-500">
                              {INSUFFICIENT_DATA_TEXT}
                            </span>
                          ) : zoneResolution?.status === "resolved" || zoneSkipReason ? (
                            <div className="space-y-1.5">
                              {zoneResolution && zoneResolution.status === "resolved" && (
                                <RuleResolutionSummary
                                  applicableRules={zoneResolution.applicableRules}
                                  specificRuleIds={new Set(zoneResolution.specificRules.map((item) => item.id))}
                                  heightUnverifiedRules={zoneResolution.heightUnverifiedRules}
                                  roomTypeCode={zoneResolution.roomTypeCode}
                                  scope="zone"
                                />
                              )}
                              {zoneSkipReason && (
                                <div
                                  data-slot="zone-last-placement-skip"
                                  className="rounded border border-amber-200 bg-amber-50/70 px-1.5 py-1 text-[11px] text-amber-900"
                                >
                                  <span className="block text-[10px] font-semibold">
                                    Дані останнього розміщення: зону пропущено
                                  </span>
                                  <p className="text-slate-700">{zoneSkipReason}</p>
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="text-xs text-slate-400">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex flex-col gap-1">
                            {isValidZoneHeight(zone.height) && (
                              <span
                                data-slot="zone-height-value"
                                className="font-mono text-xs text-slate-800"
                              >
                                {formatHeight(zone.height)}
                              </span>
                            )}
                            <ZoneHeightInput
                              key={`zone-height-${zone.id}-${zone.height ?? "missing"}`}
                              room={room}
                              zone={zone}
                              onSave={(targetZone, height) =>
                                handleZoneHeightSave(targetZone, height)
                              }
                            />
                          </div>
                        </TableCell>
                        <TableCell colSpan={3}>
                          <span
                            className={
                              isValidZoneHeight(zone.height)
                                ? "text-xs text-slate-600"
                                : "rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-800"
                            }
                          >
                            {isValidZoneHeight(zone.height)
                              ? "Висоту задано"
                              : "Висоту не задано"}
                          </span>
                        </TableCell>
                        <TableCell className="text-right" />
                      </TableRow>
                      );
                    })}
                  </React.Fragment>
                );
              })
            )}
          </TableBody>
        </Table>

        {/* Footer Hint matching Figma 02-rooms */}
        <div className="px-4 py-3 bg-[var(--bim-color-surface-subtle)] border-t border-[var(--bim-color-border-subtle)] text-xs text-[var(--bim-color-text-secondary)] flex items-center justify-between">
          <span>Клік по назві виділяє те саме приміщення на плані.</span>
          <span className="font-mono text-[11px] text-slate-600">
            {isEmptyError ? "Немає даних" : `Всього ${total}`}
          </span>
        </div>
      </div>

      {/* 3. Bottom Blocking Banner matching 02-rooms */}
      {zones.length > 0 && <p className="text-sm text-slate-600">Зони створюються на плані; тут редагується висота. Зони належать одному приміщенню.</p>}
      {zoneEditor?.draft?.kind === "zone" && zoneEditor.error && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-900">{zoneEditor.error}</p>}
      {zoneEditor?.uncertain && <button type="button" disabled={zoneEditor.busy} onClick={() => void zoneEditor.reconcile()}>Оновити дані після помилки</button>}
      {hasBlocking && (
        <section
          role="alert"
          aria-live="polite"
          data-slot="room-blocking-alert"
          className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 shadow-2xs space-y-2"
        >
          <div className="flex items-center gap-2 font-semibold text-amber-950">
            <span aria-hidden="true" className="text-amber-600 font-bold">
              ⚠
            </span>
            <span>Є причини, що блокують розміщення</span>
          </div>

          <p
            data-slot="room-blocking-description"
            className="text-xs text-amber-800 leading-relaxed"
          >
            {formatBlockingActions(rooms, { hasUnsavedChanges }, zonedRoomIds)}
            {missingTypeCount > 0 && " Тип приміщення обов’язковий для розміщення приладів."}
            {zones.some(zone => zone.height == null) && " Для зон без висоти введіть висоту в окремому рядку. Решта зон обробляються незалежно."}
          </p>

          <ul
            data-slot="room-blocking-reasons"
            className="list-disc list-inside text-xs text-amber-800 space-y-0.5"
          >
            {blockingReasons.map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
