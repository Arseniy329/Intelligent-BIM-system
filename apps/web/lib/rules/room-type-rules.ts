import type { RoomType } from "@bim/contracts";
import type { Rule } from "@/lib/api/rules";
import { DEFAULT_ROOM_TYPES, getRoomTypeName } from "@/lib/rooms/room-types-api";

export const ALL_ROOM_TYPES_FILTER = "__all__";
export const UNIVERSAL_ROOM_TYPE_FILTER = "__universal__";
export const NOT_PROVIDED_ROOM_TYPE_GROUP = "__not_provided__";
export const UNIVERSAL_ROOM_TYPE_LABEL = "Усі типи приміщень";
export const UNIVERSAL_ROOM_TYPE_GROUP_LABEL = "Усі типи приміщень (загальні)";
export const NOT_PROVIDED_ROOM_TYPE_LABEL = "Не надано";
export const NOT_PROVIDED_ROOM_TYPE_GROUP_LABEL = "Область не надано";
export const NOT_PROVIDED_ROOM_TYPE_EXPLANATION =
  "Область дії правила не надано; не застосовується автоматично.";
export const INSUFFICIENT_DATA_TEXT = "недостатньо даних";
export const HEIGHT_UNVERIFIED_TEXT = "висоту не перевірено";
export const PRELIMINARY_ZONE_SELECTION_TEXT = "Попередній відбір за типом і висотою зони";
export const ZONE_SKIPPED_TEXT = "зону пропущено при розміщенні";

export function isRoomTypeAssigned(roomType: string | null | undefined): roomType is string {
  if (typeof roomType !== "string") return false;
  const trimmed = roomType.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== "unknown";
}

export type RuleRoomTypeScope =
  | { kind: "general" }
  | { kind: "not_provided"; reason: "missing" | "unknown" }
  | { kind: "specific"; codes: string[]; rawTokens: string[]; hasUnknown: boolean };

/**
 * Resolves a rule's room-type scope into one of three explicit states:
 * - `"general"`: ONLY when `room_type === null` (explicit universal confirmation).
 * - `"not_provided"`: when `room_type` is omitted (`undefined`), empty/blank, or
 *   contains only `"unknown"` markers. Never collapses omitted/`unknown` into `"general"`.
 * - `"specific"`: at least one known/custom room type token, preserving `hasUnknown` if mixed.
 */
export function resolveRuleRoomTypeScope(
  rule: Pick<Rule, "room_type">,
  catalog?: RoomType[],
): RuleRoomTypeScope {
  if (rule.room_type === null) {
    return { kind: "general" };
  }
  if (typeof rule.room_type !== "string") {
    return { kind: "not_provided", reason: "missing" };
  }

  const tokens = rule.room_type
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (tokens.length === 0) {
    return { kind: "not_provided", reason: "missing" };
  }

  const rawTokens = tokens.filter((part) => part.toLowerCase() !== "unknown");
  const hasUnknown = rawTokens.length < tokens.length;

  if (rawTokens.length === 0) {
    return { kind: "not_provided", reason: "unknown" };
  }

  return {
    kind: "specific",
    codes: rawTokens.map((raw) => normalizeRoomTypeCode(raw, catalog)),
    rawTokens,
    hasUnknown,
  };
}

/**
 * Splits a rule's `room_type` field into normalized non-`unknown` raw tokens.
 * Callers distinguishing universal vs unprovided vs specific scope must use
 * `resolveRuleRoomTypeScope` rather than treating `[]` as universal.
 */
export function parseRuleRoomTypes(rule: Pick<Rule, "room_type">): string[] {
  if (!rule.room_type) return [];
  return rule.room_type
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part.toLowerCase() !== "unknown");
}

/**
 * Resolves a room type code or localized Ukrainian label/example to its canonical
 * catalog code (e.g. "kitchen" -> "kitchen", "коридор" -> "corridor").
 */
export function normalizeRoomTypeCode(
  rawCodeOrName: string,
  catalog?: RoomType[],
): string {
  const trimmed = rawCodeOrName.trim();
  const lowered = trimmed.toLowerCase();
  const effectiveCatalog = (catalog && catalog.length > 0 ? catalog : DEFAULT_ROOM_TYPES).filter(
    (item) => item.code !== "unknown",
  );

  const exactCode = effectiveCatalog.find((item) => item.code.toLowerCase() === lowered);
  if (exactCode) return exactCode.code;

  const exactName = effectiveCatalog.find((item) => item.name.toLowerCase() === lowered);
  if (exactName) return exactName.code;

  const exampleOrSegmentMatch = effectiveCatalog.find((item) => {
    const segments = item.name.split(",").map((s) => s.trim().toLowerCase());
    if (segments.includes(lowered)) return true;
    return item.examples.some((ex) => ex.trim().toLowerCase() === lowered);
  });
  if (exampleOrSegmentMatch) return exampleOrSegmentMatch.code;

  return lowered;
}

/**
 * Formats a rule's room-type scope for human-readable Ukrainian display.
 */
export function formatRuleRoomTypeScope(
  rule: Pick<Rule, "room_type">,
  catalog?: RoomType[],
): string {
  const scope = resolveRuleRoomTypeScope(rule, catalog);
  if (scope.kind === "general") {
    return UNIVERSAL_ROOM_TYPE_LABEL;
  }
  if (scope.kind === "not_provided") {
    return NOT_PROVIDED_ROOM_TYPE_LABEL;
  }
  const labels = scope.rawTokens.map((raw, index) => {
    const code = scope.codes[index];
    return getRoomTypeName(code, catalog) ?? raw;
  });
  if (scope.hasUnknown) {
    labels.push(NOT_PROVIDED_ROOM_TYPE_LABEL);
  }
  return labels.join(" · ");
}

export function isRuleSpecificToRoomType(
  rule: Pick<Rule, "room_type">,
  roomTypeCode: string,
  catalog?: RoomType[],
): boolean {
  const target = normalizeRoomTypeCode(roomTypeCode, catalog);
  const scope = resolveRuleRoomTypeScope(rule, catalog);
  return scope.kind === "specific" && scope.codes.includes(target);
}

export function hasRuleHeightBounds(
  rule: Pick<Rule, "room_height_min" | "room_height_max">,
): boolean {
  return rule.room_height_min != null || rule.room_height_max != null;
}

export function isValidRoomHeight(height: number | null | undefined): height is number {
  return typeof height === "number" && Number.isFinite(height) && height > 0;
}

export type RuleHeightEvaluation = "applicable" | "height_unverified" | "excluded";

/**
 * Evaluates a rule's height bounds against a single height value matching backend
 * `select_rule_for_room` semantics:
 * - Rules without height bounds are always `"applicable"` (even when height is unknown).
 * - Rules with height bounds are `"height_unverified"` when height is unknown (never `"applicable"`).
 * - When height is known, bounds are inclusive: `min <= height <= max`.
 */
export function evaluateRuleHeight(
  rule: Pick<Rule, "room_height_min" | "room_height_max">,
  height: number | null | undefined,
): RuleHeightEvaluation {
  if (!hasRuleHeightBounds(rule)) {
    return "applicable";
  }
  if (!isValidRoomHeight(height)) {
    return "height_unverified";
  }
  if (rule.room_height_min != null && height < rule.room_height_min) {
    return "excluded";
  }
  if (rule.room_height_max != null && height > rule.room_height_max) {
    return "excluded";
  }
  return "applicable";
}

export function matchesRuleHeight(
  rule: Pick<Rule, "room_height_min" | "room_height_max">,
  height: number | null | undefined,
): boolean {
  return evaluateRuleHeight(rule, height) === "applicable";
}

export type RoomRulesResolution =
  | {
      status: "insufficient_data";
      reason: string;
      specificRules: [];
      generalRules: [];
      applicableRules: [];
      heightUnverifiedRules: [];
    }
  | {
      status: "resolved";
      roomTypeCode: string;
      specificRules: Rule[];
      generalRules: Rule[];
      applicableRules: Rule[];
      heightUnverifiedRules: Rule[];
    };

/**
 * Resolves which rules apply to a room (or single zone) based on its assigned type
 * and height, aligned with backend `select_rule_for_room`:
 * - Without an assigned room type, returns `"insufficient_data"`.
 * - When height is unknown, unrestricted rules remain in `applicableRules`, while
 *   height-constrained rules are classified in `heightUnverifiedRules` («висоту не перевірено»).
 */
export function resolveRulesForRoom(
  rules: readonly Rule[],
  roomType: string | null | undefined,
  height?: number | null,
  catalog?: RoomType[],
): RoomRulesResolution {
  if (!isRoomTypeAssigned(roomType)) {
    return {
      status: "insufficient_data",
      reason: "Не обрано тип приміщення",
      specificRules: [],
      generalRules: [],
      applicableRules: [],
      heightUnverifiedRules: [],
    };
  }

  const roomTypeCode = normalizeRoomTypeCode(roomType, catalog);
  const specificRules: Rule[] = [];
  const generalRules: Rule[] = [];
  const unverifiedSpecific: Rule[] = [];
  const unverifiedGeneral: Rule[] = [];

  for (const rule of rules) {
    const scope = resolveRuleRoomTypeScope(rule, catalog);
    if (scope.kind === "not_provided") {
      continue;
    }
    const isUniversal = scope.kind === "general";
    const isSpecific = scope.kind === "specific" && scope.codes.includes(roomTypeCode);
    if (!isUniversal && !isSpecific) {
      continue;
    }

    const heightEval = evaluateRuleHeight(rule, height);
    if (heightEval === "applicable") {
      if (isSpecific) specificRules.push(rule);
      else generalRules.push(rule);
    } else if (heightEval === "height_unverified") {
      if (isSpecific) unverifiedSpecific.push(rule);
      else unverifiedGeneral.push(rule);
    }
  }

  return {
    status: "resolved",
    roomTypeCode,
    specificRules,
    generalRules,
    applicableRules: [...specificRules, ...generalRules],
    heightUnverifiedRules: [...unverifiedSpecific, ...unverifiedGeneral],
  };
}

export interface ZoneHeightInput {
  id: string;
  name?: string | null;
  height?: number | null;
  /** Optional backend skip flag (e.g., zone outside edited room contour). */
  skipped?: boolean;
  /** Optional backend skip reason from `build_placement_targets`. */
  skipReason?: string | null;
}

export interface ZoneRulesEntry {
  zoneId: string;
  zoneName: string;
  height: number | null;
  skipped: boolean;
  skipReason: string | null;
  resolution: RoomRulesResolution;
}

export interface ZonedRoomResolutionOptions {
  /**
   * True only when the backend explicitly attests that geometry verification matches
   * the current room/zone polygons. Until the API exposes a server-side freshness
   * indicator, UI callers leave this unset so `isPreliminary` stays true and the
   * list is always captioned «Попередній відбір за типом і висотою зони».
   */
  geometryVerifiedByBackend?: boolean;
  /**
   * Zone IDs skipped by backend `build_placement_targets` (e.g. out-of-contour zones),
   * optionally mapped to their backend skip reason.
   */
  skippedZoneReasons?: ReadonlyMap<string, string> | ReadonlySet<string>;
  /**
   * Backend-reported uncovered remainder reason (`scope === "remainder"`).
   * Uncovered areas are separate skipped targets without confirmed height and never
   * make a height-restricted rule applicable.
   */
  uncoveredRemainderReason?: string | null;
}

export type ZonedRoomRulesResolution =
  | {
      status: "insufficient_data";
      reason: string;
      isPreliminary: boolean;
      zones: [];
      specificRules: [];
      generalRules: [];
      applicableRules: [];
      heightUnverifiedRules: [];
      skippedZones: [];
      uncoveredRemainderReason: null;
    }
  | {
      status: "resolved";
      roomTypeCode: string;
      isPreliminary: boolean;
      zones: ZoneRulesEntry[];
      specificRules: Rule[];
      generalRules: Rule[];
      applicableRules: Rule[];
      heightUnverifiedRules: Rule[];
      skippedZones: ZoneRulesEntry[];
      uncoveredRemainderReason: string | null;
    };

/**
 * Evaluates rules per zone for a zoned room (aligned with backend `build_placement_targets` +
 * `select_rule_for_room`, without duplicating polygon/tolerance geometry logic in frontend):
 * - Zones skipped by backend placement (e.g. outside an edited room contour) are excluded
 *   from making any rule applicable to the room.
 * - Uncovered room remainders (`uncoveredRemainderReason`) are surfaced separately and
 *   never treated as a zone with confirmed height.
 * - When `geometryVerifiedByBackend` is false/absent, `isPreliminary` is true so the UI
 *   explicitly captions the list as «Попередній відбір за типом і висотою зони».
 */
export function resolveRulesForZonedRoom(
  rules: readonly Rule[],
  roomType: string | null | undefined,
  zones: readonly ZoneHeightInput[],
  catalog?: RoomType[],
  options?: ZonedRoomResolutionOptions,
): ZonedRoomRulesResolution {
  const isPreliminary = !options?.geometryVerifiedByBackend;

  if (!isRoomTypeAssigned(roomType)) {
    return {
      status: "insufficient_data",
      reason: "Не обрано тип приміщення",
      isPreliminary,
      zones: [],
      specificRules: [],
      generalRules: [],
      applicableRules: [],
      heightUnverifiedRules: [],
      skippedZones: [],
      uncoveredRemainderReason: null,
    };
  }

  const roomTypeCode = normalizeRoomTypeCode(roomType, catalog);
  const specificById = new Map<string, Rule>();
  const generalById = new Map<string, Rule>();
  const unverifiedById = new Map<string, Rule>();
  const skippedReasons = options?.skippedZoneReasons;

  const zoneEntries: ZoneRulesEntry[] = zones.map((zone, index) => {
    const zoneHeight = isValidRoomHeight(zone.height) ? zone.height : null;
    const fromOption =
      skippedReasons instanceof Map
        ? skippedReasons.get(zone.id)
        : skippedReasons?.has(zone.id)
          ? ZONE_SKIPPED_TEXT
          : undefined;
    const skipReason = zone.skipReason?.trim() || fromOption?.trim() || (zone.skipped ? ZONE_SKIPPED_TEXT : null);
    const skipped = Boolean(skipReason);

    if (skipped) {
      return {
        zoneId: zone.id,
        zoneName: zone.name?.trim() || `Зона ${index + 1}`,
        height: zoneHeight,
        skipped: true,
        skipReason,
        resolution: {
          status: "resolved",
          roomTypeCode,
          specificRules: [],
          generalRules: [],
          applicableRules: [],
          heightUnverifiedRules: [],
        },
      };
    }

    const resolution = resolveRulesForRoom(rules, roomType, zoneHeight, catalog);
    if (resolution.status === "resolved") {
      for (const rule of resolution.specificRules) {
        if (!specificById.has(rule.id)) specificById.set(rule.id, rule);
      }
      for (const rule of resolution.generalRules) {
        if (!generalById.has(rule.id)) generalById.set(rule.id, rule);
      }
      for (const rule of resolution.heightUnverifiedRules) {
        if (!unverifiedById.has(rule.id)) unverifiedById.set(rule.id, rule);
      }
    }
    return {
      zoneId: zone.id,
      zoneName: zone.name?.trim() || `Зона ${index + 1}`,
      height: zoneHeight,
      skipped: false,
      skipReason: null,
      resolution,
    };
  });

  const specificRules = [...specificById.values()];
  const generalRules = [...generalById.values()];
  const applicableIds = new Set([...specificById.keys(), ...generalById.keys()]);
  const heightUnverifiedRules = [...unverifiedById.values()].filter(
    (rule) => !applicableIds.has(rule.id),
  );
  const skippedZones = zoneEntries.filter((entry) => entry.skipped);
  const uncoveredRemainderReason = options?.uncoveredRemainderReason?.trim() || null;

  return {
    status: "resolved",
    roomTypeCode,
    isPreliminary,
    zones: zoneEntries,
    specificRules,
    generalRules,
    applicableRules: [...specificRules, ...generalRules],
    heightUnverifiedRules,
    skippedZones,
    uncoveredRemainderReason,
  };
}

/**
 * Filters rules by room type filter value:
 * - ALL_ROOM_TYPES_FILTER: returns all rules (including unprovided scope rules in catalog)
 * - UNIVERSAL_ROOM_TYPE_FILTER: returns only confirmed general rules (`scope.kind === "general"`)
 * - Specific room type code: returns type-specific rules first, followed by confirmed general rules
 */
export function filterRulesByRoomType(
  rules: readonly Rule[],
  roomTypeFilter: string,
  catalog?: RoomType[],
): Rule[] {
  if (!roomTypeFilter || roomTypeFilter === ALL_ROOM_TYPES_FILTER) {
    return [...rules];
  }
  if (roomTypeFilter === UNIVERSAL_ROOM_TYPE_FILTER) {
    return rules.filter((rule) => resolveRuleRoomTypeScope(rule, catalog).kind === "general");
  }

  const target = normalizeRoomTypeCode(roomTypeFilter, catalog);
  const specific: Rule[] = [];
  const general: Rule[] = [];

  for (const rule of rules) {
    const scope = resolveRuleRoomTypeScope(rule, catalog);
    if (scope.kind === "not_provided") {
      continue;
    }
    if (scope.kind === "general") {
      general.push(rule);
    } else if (scope.codes.includes(target)) {
      specific.push(rule);
    }
  }

  return [...specific, ...general];
}

export interface RoomTypeRuleGroup {
  key: string;
  label: string;
  scopeKind: "specific" | "general" | "not_provided";
  isUniversal: boolean;
  rules: Rule[];
}

/**
 * Groups rules by room type, placing specific room-type groups first,
 * confirmed universal rules («Усі типи приміщень (загальні)») next,
 * and rules without a provided scope («Область не надано») last.
 */
export function groupRulesByRoomType(
  rules: readonly Rule[],
  catalog?: RoomType[],
): RoomTypeRuleGroup[] {
  const effectiveCatalog = (catalog && catalog.length > 0 ? catalog : DEFAULT_ROOM_TYPES).filter(
    (item) => item.code !== "unknown",
  );
  const order = new Map(effectiveCatalog.map((item, idx) => [item.code, idx]));
  const map = new Map<string, RoomTypeRuleGroup>();

  for (const rule of rules) {
    const scope = resolveRuleRoomTypeScope(rule, catalog);
    if (scope.kind === "general") {
      const existing = map.get(UNIVERSAL_ROOM_TYPE_FILTER);
      if (existing) {
        existing.rules.push(rule);
      } else {
        map.set(UNIVERSAL_ROOM_TYPE_FILTER, {
          key: UNIVERSAL_ROOM_TYPE_FILTER,
          label: UNIVERSAL_ROOM_TYPE_GROUP_LABEL,
          scopeKind: "general",
          isUniversal: true,
          rules: [rule],
        });
      }
      continue;
    }

    if (scope.kind === "not_provided") {
      const existing = map.get(NOT_PROVIDED_ROOM_TYPE_GROUP);
      if (existing) {
        existing.rules.push(rule);
      } else {
        map.set(NOT_PROVIDED_ROOM_TYPE_GROUP, {
          key: NOT_PROVIDED_ROOM_TYPE_GROUP,
          label: NOT_PROVIDED_ROOM_TYPE_GROUP_LABEL,
          scopeKind: "not_provided",
          isUniversal: false,
          rules: [rule],
        });
      }
      continue;
    }

    const seenForRule = new Set<string>();
    scope.codes.forEach((code, index) => {
      if (seenForRule.has(code)) return;
      seenForRule.add(code);
      const raw = scope.rawTokens[index];
      const label = getRoomTypeName(code, catalog) ?? raw;
      const existing = map.get(code);
      if (existing) {
        existing.rules.push(rule);
      } else {
        map.set(code, {
          key: code,
          label,
          scopeKind: "specific",
          isUniversal: false,
          rules: [rule],
        });
      }
    });
  }

  const kindRank: Record<RoomTypeRuleGroup["scopeKind"], number> = {
    specific: 0,
    general: 1,
    not_provided: 2,
  };

  return [...map.values()].sort((a, b) => {
    if (a.scopeKind !== b.scopeKind) {
      return kindRank[a.scopeKind] - kindRank[b.scopeKind];
    }
    const orderA = order.get(a.key) ?? Number.MAX_SAFE_INTEGER;
    const orderB = order.get(b.key) ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return a.label.localeCompare(b.label, "uk");
  });
}

export interface RoomTypeFilterOption {
  code: string;
  label: string;
}

/**
 * Returns the full dropdown list of room type filter options: all known catalog
 * types plus any additional custom room types present in the loaded rules.
 */
export function getRoomTypeFilterOptions(
  rules: readonly Rule[],
  catalog?: RoomType[],
): RoomTypeFilterOption[] {
  const effectiveCatalog = (catalog && catalog.length > 0 ? catalog : DEFAULT_ROOM_TYPES).filter(
    (item) => item.code !== "unknown",
  );
  const options: RoomTypeFilterOption[] = effectiveCatalog.map((item) => ({
    code: item.code,
    label: item.name,
  }));
  const seen = new Set(options.map((opt) => opt.code));

  for (const rule of rules) {
    const scope = resolveRuleRoomTypeScope(rule, catalog);
    if (scope.kind !== "specific") continue;
    scope.codes.forEach((code, index) => {
      if (!seen.has(code)) {
        seen.add(code);
        options.push({ code, label: getRoomTypeName(code, catalog) ?? scope.rawTokens[index] });
      }
    });
  }

  return options;
}
