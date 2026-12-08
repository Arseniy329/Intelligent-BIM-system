import type { RoomType } from "@bim/contracts";
import type { Rule } from "@/lib/api/rules";
import { DEFAULT_ROOM_TYPES, getRoomTypeName } from "@/lib/rooms/room-types-api";

export const ALL_ROOM_TYPES_FILTER = "__all__";
export const UNIVERSAL_ROOM_TYPE_FILTER = "__universal__";
export const UNIVERSAL_ROOM_TYPE_LABEL = "Усі типи приміщень";
export const UNIVERSAL_ROOM_TYPE_GROUP_LABEL = "Усі типи приміщень (загальні)";
export const INSUFFICIENT_DATA_TEXT = "недостатньо даних";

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

export function matchesRuleHeight(
  rule: Pick<Rule, "room_height_min" | "room_height_max">,
  height: number | null | undefined,
): boolean {
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) {
    return true;
  }
  if (rule.room_height_min != null && height < rule.room_height_min) {
    return false;
  }
  if (rule.room_height_max != null && height > rule.room_height_max) {
    return false;
  }
  return true;
}

export type RoomRulesResolution =
  | {
      status: "insufficient_data";
      reason: string;
      specificRules: [];
      generalRules: [];
      applicableRules: [];
    }
  | {
      status: "resolved";
      roomTypeCode: string;
      specificRules: Rule[];
      generalRules: Rule[];
      applicableRules: Rule[];
    };

/**
 * Resolves which rules apply to a room based on its assigned type and optional height.
 * Per BIM-221 / BIM-248: without an assigned room type, returns "insufficient_data".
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
    };
  }

  const roomTypeCode = normalizeRoomTypeCode(roomType, catalog);
  const specificRules: Rule[] = [];
  const generalRules: Rule[] = [];

  for (const rule of rules) {
    if (!matchesRuleHeight(rule, height)) {
      continue;
    }
    const rawTypes = parseRuleRoomTypes(rule);
    if (rawTypes.length === 0) {
      generalRules.push(rule);
    } else if (rawTypes.some((raw) => normalizeRoomTypeCode(raw, catalog) === roomTypeCode)) {
      specificRules.push(rule);
    }
  }

  return {
    status: "resolved",
    roomTypeCode,
    specificRules,
    generalRules,
    applicableRules: [...specificRules, ...generalRules],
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
