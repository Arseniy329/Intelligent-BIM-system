/**
 * Room State Triad Data Contracts & Helper Utilities (BIM-72 / BIM-129 / BIM-82)
 *
 * State Triad comprises three strictly independent axes:
 * 1. Source: auto vs manual
 * 2. Confirmation: confirmed vs unconfirmed
 * 3. Completeness: sufficient vs insufficient
 *
 * A manually drawn room MUST still require explicit confirmation.
 * Missing type and missing height are completeness issues, NOT confirmation states.
 */

import type { Room as ContractRoom } from "@bim/contracts";

export type RoomSource = "auto" | "manual" | "automatic";

export type RoomConfirmationStatus = "confirmed" | "unconfirmed";

export type RoomCompletenessStatus = "sufficient" | "insufficient";

export type RuleVerificationStatus =
  | "verified"
  | "needs_review"
  | "review_needed"
  | "insufficient_data";

export type RuleStatus = RuleVerificationStatus;

/**
 * Returns true when the given status represents a rule that could not be
 * evaluated because required room data is missing.
 */
export function isInsufficientDataStatus(
  status: string | null | undefined
): boolean {
  return status === "insufficient_data";
}

export interface RoomPoint {
  x: number;
  y: number;
}

export interface Room {
  id?: string;
  drawingId?: string;
  number?: string;
  name: string;
  roomType: string | null;
  type?: string | null; // Compatibility with legacy @bim/contracts Room.type
  height: number | null;
  area: number;
  source: RoomSource;
  isConfirmed: boolean;
  status?: RoomConfirmationStatus;
  polygon?: RoomPoint[];
  hasUnsavedChanges?: boolean;
  isDirty?: boolean;
  ruleStatus?: RuleVerificationStatus | null;
  rule_status?: RuleVerificationStatus | null;
  ruleReason?: string | null;
  rule_reason?: string | null;
  reason?: string | null;
  status_reason?: string | null;
}

export const RULE_STATUS_VALUES: readonly RuleVerificationStatus[] = [
  "verified",
  "needs_review",
  "review_needed",
  "insufficient_data",
];

/**
 * Returns typed verification/placement status and explicit reason for a room.
 * Distinctly separates local input completeness (e.g. missing height) from server
 * evaluation results, and ensures complete input is NOT auto-marked verified.
 */
export function getRoomRuleStatusAndReason(room: Room): {
  status: RuleVerificationStatus;
  reason: string | null;
} {
  // 1. Local input completeness checks:
  const heightMissing =
    room.height == null || room.height <= 0 || !Number.isFinite(room.height);
  const typeVal = room.roomType ?? room.type;
  const typeMissing = !typeVal || typeVal.trim() === "" || typeVal === "unknown";

  if (heightMissing && typeMissing) {
    return { status: "insufficient_data", reason: "Не введено висоту та тип" };
  }
  if (heightMissing) {
    return { status: "insufficient_data", reason: "Не введено висоту" };
  }
  if (typeMissing) {
    return { status: "insufficient_data", reason: "Не обрано тип приміщення" };
  }

  // 2. Room input data is complete. Server status and reason are authoritative:
  const rawRecord = room as unknown as Record<string, unknown>;
  const rawStatus =
    room.ruleStatus ??
    room.rule_status ??
    rawRecord.review_status ??
    rawRecord.reviewStatus ??
    null;

  const rawReason =
    room.ruleReason ??
    room.rule_reason ??
    room.reason ??
    room.status_reason ??
    rawRecord.statusReason ??
    rawRecord.ruleReason ??
    null;

  if (
    rawStatus &&
    RULE_STATUS_VALUES.includes(rawStatus as RuleVerificationStatus)
  ) {
    return {
      status: rawStatus as RuleVerificationStatus,
      reason: typeof rawReason === "string" ? rawReason : null,
    };
  }

  if (typeof rawReason === "string" && rawReason.trim().length > 0) {
    return {
      status: "insufficient_data",
      reason: rawReason.trim(),
    };
  }

  // 3. Complete input, but rule evaluation has not succeeded or been confirmed:
  // MUST NOT automatically mark as verified!
  return {
    status: "needs_review",
    reason: null,
  };
}

/**
 * Room row shape rendered in the rooms table and drawing detail panels.
 */
export type RoomListItem = Room;
export type RoomRow = Room;
export type RoomWithRules = Room;

export const MISSING_ZONE_HEIGHT_TEXT = "недостатньо даних";

/**
 * A part of a room with its own ceiling height (BIM-73 / BIM-185).
 * Zones are stored as children of the room; `height` is the zone ceiling
 * height in metres and is empty until the engineer enters a valid value.
 */
export interface RoomZone {
  id: string;
  name: string;
  height?: number | null;
  roomId?: string;
  drawingId?: string;
  area?: number;
  polygon?: RoomPoint[];
  /** Optional backend skip status (e.g. zone outside edited room contour). */
  skipped?: boolean;
  skipReason?: string | null;
}

/**
 * A room with its zones embedded, so the rooms table can render one row per
 * zone directly under the parent room without a separate lookup.
 */
export interface RoomWithZones extends Room {
  zones?: RoomZone[];
}

export const BLOCKING_REASONS = {
  UNSAVED_CHANGES: "Незбережені зміни",
  UNCONFIRMED_ROOMS: "! Не підтверджено",
  INCOMPLETE_DATA: "? Недостатньо даних",
} as const;

export type RoomBlockingReason =
  (typeof BLOCKING_REASONS)[keyof typeof BLOCKING_REASONS];

export interface RoomBlockingReasonsOptions {
  hasUnsavedChanges?: boolean;
}

/**
 * Returns true if and only if valid room type is assigned and room height > 0.
 * Missing type or missing height are never treated as valid defaults or 0.
 */
export function isRoomDataComplete(room: Room): boolean {
  const roomType =
    room.roomType !== undefined ? room.roomType : (room.type ?? null);

  if (roomType == null || roomType.trim() === "" || roomType === "unknown") {
    return false;
  }

  if (room.height == null || room.height <= 0 || !Number.isFinite(room.height)) {
    return false;
  }

  return true;
}

/**
 * Derives the completeness status of a room: 'sufficient' | 'insufficient'.
 */
export function getRoomCompletenessStatus(room: Room): RoomCompletenessStatus {
  return isRoomDataComplete(room) ? "sufficient" : "insufficient";
}

/**
 * Derives the confirmation status of a room: 'confirmed' | 'unconfirmed'.
 */
export function getRoomConfirmationStatus(room: Room): RoomConfirmationStatus {
  if (room.isConfirmed !== undefined) {
    return room.isConfirmed ? "confirmed" : "unconfirmed";
  }
  if (room.status !== undefined) {
    return room.status;
  }
  return "unconfirmed";
}

/**
 * Aggregates all blocking reasons across rooms with strict priority:
 * 1. Unsaved changes (if present)
 * 2. Unconfirmed rooms (! Не підтверджено)
 * 3. Rooms missing type or height (? Недостатньо даних)
 *
 * Returns ALL applicable reasons in priority order, never truncating to only the first one.
 */
export function getRoomBlockingReasons(
  rooms: Room[],
  options?: RoomBlockingReasonsOptions | boolean,
  zonedRoomIds: ReadonlySet<string> = new Set()
): string[] {
  const reasons: string[] = [];

  const hasUnsavedOption =
    typeof options === "boolean"
      ? options
      : Boolean(options?.hasUnsavedChanges);

  const hasUnsaved =
    hasUnsavedOption ||
    rooms.some((room) => Boolean(room.hasUnsavedChanges || room.isDirty));

  // Priority 1: Unsaved changes (if present)
  if (hasUnsaved) {
    reasons.push(BLOCKING_REASONS.UNSAVED_CHANGES);
  }

  // Priority 2: Unconfirmed rooms (! Не підтверджено)
  const hasUnconfirmed = rooms.some((room) => {
    if (room.isConfirmed !== undefined) {
      return !room.isConfirmed;
    }
    if (room.status !== undefined) {
      return room.status === "unconfirmed";
    }
    return true;
  });

  if (hasUnconfirmed) {
    reasons.push(BLOCKING_REASONS.UNCONFIRMED_ROOMS);
  }

  // Priority 3: Rooms missing type or height (? Недостатньо даних)
  // BIM-73 uses zone heights instead of the parent height. Missing zone heights
  // are reported by /place, which can still place devices in the other zones.
  const hasIncomplete = rooms.some((room) => room.id && zonedRoomIds.has(room.id)
    ? !room.roomType?.trim() || room.roomType === "unknown"
    : !isRoomDataComplete(room));
  if (hasIncomplete) {
    reasons.push(BLOCKING_REASONS.INCOMPLETE_DATA);
  }

  return reasons;
}

/**
 * Ukrainian pluralization for rooms count.
 * 1 приміщення, 2 приміщення, 5 приміщень, 21 приміщення, etc.
 */
export function pluralizeRooms(count: number): string {
  const abs = Math.abs(count);
  const mod10 = abs % 10;
  const mod100 = abs % 100;

  if (mod100 >= 11 && mod100 <= 19) {
    return `${count} приміщень`;
  }
  if (mod10 === 1) {
    return `${count} приміщення`;
  }
  if (mod10 >= 2 && mod10 <= 4) {
    return `${count} приміщення`;
  }
  return `${count} приміщень`;
}

/**
 * Aggregates concrete actionable instructions for the blocking banner matching BIM-129 layout 02-rooms.
 */
export function formatBlockingActions(
  rooms: Room[],
  options?: { hasUnsavedChanges?: boolean },
  zonedRoomIds: ReadonlySet<string> = new Set()
): string {
  const parts: string[] = [];

  if (options?.hasUnsavedChanges || rooms.some((r) => r.hasUnsavedChanges || r.isDirty)) {
    parts.push("Збережіть внесені зміни.");
  }

  // 1. Unconfirmed rooms
  const unconfirmedRooms = rooms.filter(
    (room) => room.isConfirmed === false || room.status === "unconfirmed"
  );
  if (unconfirmedRooms.length > 0) {
    const labels = unconfirmedRooms.map((r) => r.number ?? r.name);
    if (labels.length === 1) {
      parts.push(`Перевірте ${labels[0]}.`);
    } else if (labels.length === 2) {
      parts.push(`Перевірте ${labels[0]} і ${labels[1]}.`);
    } else {
      const allExceptLast = labels.slice(0, -1).join(", ");
      const last = labels[labels.length - 1];
      parts.push(`Перевірте ${allExceptLast} і ${last}.`);
    }
  }

  // 2. Rooms missing type or height (zoned rooms get heights per zone, but still require room type!)
  const incompleteRooms = rooms.filter((room) => {
    const isZoned = Boolean(room.id && zonedRoomIds.has(room.id));
    if (isZoned) {
      return (
        room.roomType == null ||
        room.roomType.trim() === "" ||
        room.roomType === "unknown"
      );
    }
    return !isRoomDataComplete(room);
  });
  if (incompleteRooms.length > 0) {
    for (const room of incompleteRooms) {
      const label = room.number ?? room.name;
      const isZoned = Boolean(room.id && zonedRoomIds.has(room.id));
      const typeMissing =
        room.roomType == null ||
        room.roomType.trim() === "" ||
        room.roomType === "unknown";
      const heightMissing =
        !isZoned &&
        (room.height == null || room.height <= 0 || !Number.isFinite(room.height));

      if (typeMissing && heightMissing) {
        parts.push(`Для ${label} оберіть тип та вкажіть висоту.`);
      } else if (typeMissing) {
        parts.push(`Для ${label} оберіть тип.`);
      } else if (heightMissing) {
        parts.push(`Для ${label} вкажіть висоту.`);
      }
    }
  }

  // Suffix reminder
  parts.push("Підтвердження контуру не заповнює дані.");

  return parts.join(" ");
}

export type ContractRoomInput = Omit<Partial<ContractRoom>, "polygon"> & {
  id: string;
  drawingId: string;
  polygon?: { x: number; y: number }[];
  source?: "auto" | "manual" | "fire_rooms";
  confirmed?: boolean;
  isConfirmed?: boolean;
  number?: string;
};

/**
 * Maps a contract Room to the State Triad Room model.
 */
export function mapContractRoomToRoom(
  contractRoom: ContractRoomInput,
  index?: number
): Room {
  const rawName = contractRoom.name?.trim() || `Приміщення ${(index ?? 0) + 1}`;
  
  // Extract number if format is e.g. "101" or "101 · Office" or "Room 101"
  let number: string | undefined = contractRoom.number;
  let name = rawName;

  if (!number) {
    const match = rawName.match(/^(?:Room\s*|Kімната\s*|Приміщення\s*)?(\d+[a-zA-Zа-яА-Я]?)(?:\s*[·\-–—]\s*(.*))?$/i);
    if (match && match[1]) {
      number = match[1];
      if (match[2]) {
        name = match[2].trim();
      }
    }
  }

  const source: RoomSource =
    contractRoom.source === "manual" ? "manual" : "auto";

  const isConfirmed = Boolean(
    contractRoom.confirmed ?? contractRoom.isConfirmed ?? false
  );

  const raw = contractRoom as unknown as Record<string, unknown>;
  const rawStatus =
    contractRoom.ruleStatus ??
    contractRoom.rule_status ??
    (raw.review_status as RuleVerificationStatus | undefined) ??
    (raw.reviewStatus as RuleVerificationStatus | undefined) ??
    (raw.status as RuleVerificationStatus | undefined) ??
    null;

  const rawReason =
    contractRoom.ruleReason ??
    contractRoom.rule_reason ??
    (raw.reason as string | undefined) ??
    (raw.status_reason as string | undefined) ??
    (raw.statusReason as string | undefined) ??
    (raw.ruleReason as string | undefined) ??
    null;

  return {
    id: contractRoom.id,
    drawingId: contractRoom.drawingId,
    number,
    name,
    roomType: contractRoom.type ?? null,
    type: contractRoom.type ?? null,
    height: contractRoom.height ?? null,
    area: contractRoom.area ?? 0,
    source,
    isConfirmed,
    status: isConfirmed ? "confirmed" : "unconfirmed",
    polygon: contractRoom.polygon ?? [],
    ruleStatus: rawStatus,
    rule_status: rawStatus,
    ruleReason: rawReason,
    rule_reason: rawReason,
    reason: rawReason,
    status_reason: rawReason,
  };
}
