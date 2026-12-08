import type { RoomType } from "@bim/contracts";
import type { Rule } from "@/lib/api/rules";
import { DEFAULT_ROOM_TYPES, getRoomTypeName } from "@/lib/rooms/room-types-api";

export const ALL_ROOM_TYPES_FILTER = "__all__";
export const UNIVERSAL_ROOM_TYPE_FILTER = "__universal__";
export const UNIVERSAL_ROOM_TYPE_LABEL = "Усі типи приміщень";
export const UNIVERSAL_ROOM_TYPE_GROUP_LABEL = "Усі типи приміщень (загальні)";
export const INSUFFICIENT_DATA_TEXT = "недостатньо даних";
export const HEIGHT_UNVERIFIED_TEXT = "висоту не перевірено";

export function isRoomTypeAssigned(roomType: string | null | undefined): roomType is string {
  if (typeof roomType !== "string") return false;
  const trimmed = roomType.trim();
  return trimmed.length > 0 && trimmed.toLowerCase() !== "unknown";
}

/**
 * Splits a rule's `room_type` field (comma-separated codes/names) into
 * normalized raw tokens. Empty array means the rule applies to all room types.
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
  const rawTypes = parseRuleRoomTypes(rule);
  if (rawTypes.length === 0) {
    return UNIVERSAL_ROOM_TYPE_LABEL;
  }
  return rawTypes
    .map((raw) => {
      const code = normalizeRoomTypeCode(raw, catalog);
      return getRoomTypeName(code, catalog) ?? raw;
    })
    .join(" · ");
}

export function isRuleSpecificToRoomType(
  rule: Pick<Rule, "room_type">,
  roomTypeCode: string,
  catalog?: RoomType[],
): boolean {
  const target = normalizeRoomTypeCode(roomTypeCode, catalog);
  const rawTypes = parseRuleRoomTypes(rule);
  return rawTypes.some((raw) => normalizeRoomTypeCode(raw, catalog) === target);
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
    const rawTypes = parseRuleRoomTypes(rule);
    const isUniversal = rawTypes.length === 0;
    const isSpecific = !isUniversal && rawTypes.some((raw) => normalizeRoomTypeCode(raw, catalog) === roomTypeCode);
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
}

export interface ZoneRulesEntry {
  zoneId: string;
  zoneName: string;
  height: number | null;
  resolution: RoomRulesResolution;
}

export type ZonedRoomRulesResolution =
  | {
      status: "insufficient_data";
      reason: string;
      zones: [];
      specificRules: [];
      generalRules: [];
      applicableRules: [];
      heightUnverifiedRules: [];
    }
  | {
      status: "resolved";
      roomTypeCode: string;
      zones: ZoneRulesEntry[];
      specificRules: Rule[];
      generalRules: Rule[];
      applicableRules: Rule[];
      heightUnverifiedRules: Rule[];
    };

/**
 * Evaluates rules per zone for a zoned room (matching backend `build_placement_targets` +
 * `select_rule_for_room`):
 * - Each zone is evaluated independently against its own height (parent room height is ignored).
 * - A height-restricted rule is applicable only if at least one zone with known height satisfies it.
 * - A height-restricted rule that matches no known-height zone is placed in `heightUnverifiedRules`
 *   only when at least one zone has unknown height; otherwise it is excluded completely.
 */
export function resolveRulesForZonedRoom(
  rules: readonly Rule[],
  roomType: string | null | undefined,
  zones: readonly ZoneHeightInput[],
  catalog?: RoomType[],
): ZonedRoomRulesResolution {
  if (!isRoomTypeAssigned(roomType)) {
    return {
      status: "insufficient_data",
      reason: "Не обрано тип приміщення",
      zones: [],
      specificRules: [],
      generalRules: [],
      applicableRules: [],
      heightUnverifiedRules: [],
    };
  }

  const roomTypeCode = normalizeRoomTypeCode(roomType, catalog);
  const specificById = new Map<string, Rule>();
  const generalById = new Map<string, Rule>();
  const unverifiedById = new Map<string, Rule>();

  const zoneEntries: ZoneRulesEntry[] = zones.map((zone, index) => {
    const zoneHeight = isValidRoomHeight(zone.height) ? zone.height : null;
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
      resolution,
    };
  });

  const specificRules = [...specificById.values()];
  const generalRules = [...generalById.values()];
  const applicableIds = new Set([...specificById.keys(), ...generalById.keys()]);
  const heightUnverifiedRules = [...unverifiedById.values()].filter(
    (rule) => !applicableIds.has(rule.id),
  );

  return {
    status: "resolved",
    roomTypeCode,
    zones: zoneEntries,
    specificRules,
    generalRules,
    applicableRules: [...specificRules, ...generalRules],
    heightUnverifiedRules,
  };
}

/**
 * Filters rules by room type filter value:
 * - ALL_ROOM_TYPES_FILTER: returns all rules
 * - UNIVERSAL_ROOM_TYPE_FILTER: returns only general rules (`room_type` is empty)
 * - Specific room type code: returns type-specific rules first, followed by general rules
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
    return rules.filter((rule) => parseRuleRoomTypes(rule).length === 0);
  }

  const target = normalizeRoomTypeCode(roomTypeFilter, catalog);
  const specific: Rule[] = [];
  const general: Rule[] = [];

  for (const rule of rules) {
    const rawTypes = parseRuleRoomTypes(rule);
    if (rawTypes.length === 0) {
      general.push(rule);
    } else if (rawTypes.some((raw) => normalizeRoomTypeCode(raw, catalog) === target)) {
      specific.push(rule);
    }
  }

  return [...specific, ...general];
}

export interface RoomTypeRuleGroup {
  key: string;
  label: string;
  isUniversal: boolean;
  rules: Rule[];
}

/**
 * Groups rules by room type, placing specific room-type groups first and
 * universal rules ("Усі типи приміщень (загальні)") last.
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
    const rawTypes = parseRuleRoomTypes(rule);
    if (rawTypes.length === 0) {
      const existing = map.get(UNIVERSAL_ROOM_TYPE_FILTER);
      if (existing) {
        existing.rules.push(rule);
      } else {
        map.set(UNIVERSAL_ROOM_TYPE_FILTER, {
          key: UNIVERSAL_ROOM_TYPE_FILTER,
          label: UNIVERSAL_ROOM_TYPE_GROUP_LABEL,
          isUniversal: true,
          rules: [rule],
        });
      }
      continue;
    }

    const seenForRule = new Set<string>();
    for (const raw of rawTypes) {
      const code = normalizeRoomTypeCode(raw, catalog);
      if (seenForRule.has(code)) continue;
      seenForRule.add(code);
      const label = getRoomTypeName(code, catalog) ?? raw;
      const existing = map.get(code);
      if (existing) {
        existing.rules.push(rule);
      } else {
        map.set(code, {
          key: code,
          label,
          isUniversal: false,
          rules: [rule],
        });
      }
    }
  }

  return [...map.values()].sort((a, b) => {
    if (a.isUniversal !== b.isUniversal) return a.isUniversal ? 1 : -1;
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
    for (const raw of parseRuleRoomTypes(rule)) {
      const code = normalizeRoomTypeCode(raw, catalog);
      if (!seen.has(code)) {
        seen.add(code);
        options.push({ code, label: getRoomTypeName(code, catalog) ?? raw });
      }
    }
  }

  return options;
}
