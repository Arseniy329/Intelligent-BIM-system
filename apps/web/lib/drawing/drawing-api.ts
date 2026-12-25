import type { DrawingDetailResponse, DrawingResult, DrawingStatus as ContractDrawingStatus, ProcessingJob, RequestedDrawingUnits } from "@bim/contracts";
import { apiFetch, ApiAuthenticationError, ApiConfigurationError, ApiHttpError, DRAWINGS_API_PATH } from "@/lib/api";
import { isDrawingDemoEnabled } from "./demo-mode";

// FastAPI preserves requested units until parsing; shared DrawingDetailResponse
// currently allows only resolved mm/m. Keep this wire adaptation local to the client.
export type DrawingDetail = Omit<DrawingDetailResponse, "units" | "status"> & { units: RequestedDrawingUnits; status: DrawingDetailResponse["status"] | ContractDrawingStatus };
// GET returns the stored report of the last placement next to the contract fields
// (the generated `DrawingResult` stays untouched), so it survives a reload.
export type DrawingResultView = DrawingResult & { placementReport?: PlacementReport };
export type DrawingResponse = DrawingDetail | DrawingResultView;
// The synchronous POST endpoints return snake_case acknowledgements, not jobs.
// `status: "processed"` only says the placement step finished. Whether every room
// and zone was handled is in `placementStatus`; what was skipped and why is in
// `placementIssues`.
export type PlacementStatus = "complete" | "partial" | "insufficient_data";
export interface PlacementIssue {
  /** Room, optionally with the zone, the issue belongs to. */
  title: string;
  reason: string;
}
export interface SkippedPlacementTarget {
  roomId: string | null;
  zoneId: string | null;
  scope: string | null;
  reason: string;
}
export type PlacementReport = {
  placementStatus?: PlacementStatus;
  deviceCount?: number;
  placementIssues?: PlacementIssue[];
  /** Structured backend skipped targets from `summarize_outcomes` (e.g. out-of-contour zones, uncovered remainders). */
  skippedTargets?: SkippedPlacementTarget[];
  /** Warnings of the step that do not fail it, e.g. exits not saved or an unconfirmed evacuation route. */
  warnings?: string[];
};
export type DrawingOperation = { drawingId: string; status: "processing" | "processed" } & PlacementReport;
export type ProcessingResponse = DrawingOperation | DrawingResultView | ProcessingJob;
export interface DrawingApi {
  getDrawing(id: string, signal?: AbortSignal): Promise<DrawingResponse>;
  processDrawing(id: string, signal?: AbortSignal): Promise<ProcessingResponse>;
  placeDrawing?(id: string, signal?: AbortSignal): Promise<DrawingOperation | DrawingResultView>;
  // Only adapters with an actual job endpoint (currently the explicit demo) poll.
  getJob?(id: string, signal?: AbortSignal): Promise<ProcessingJob>;
}

export type DrawingStatus = "pending" | "processing" | "done" | "error";

export interface DrawingListItem {
  id: string;
  filename: string;
  createdAt: string;
  status: DrawingStatus;
}

const drawingListStatuses: readonly DrawingStatus[] = ["pending", "processing", "done", "error"];

function normalizeDrawingListStatus(value: unknown): DrawingStatus {
  return typeof value === "string" && drawingListStatuses.includes(value as DrawingStatus)
    ? value as DrawingStatus
    : "processing";
}

function normalizeDrawingListItem(value: unknown): DrawingListItem | null {
  if (!record(value) || typeof value.id !== "string" || !value.id ||
    typeof value.filename !== "string" || typeof value.created_at !== "string")
    return null;
  return {
    id: value.id,
    filename: value.filename,
    createdAt: value.created_at,
    status: normalizeDrawingListStatus(value.status),
  };
}

export async function listDrawings(signal?: AbortSignal): Promise<DrawingListItem[]> {
  const response = await apiFetch(DRAWINGS_API_PATH, { method: "GET", signal, cache: "no-store" });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const detail = record(body)
      ? [body.detail, body.message, body.error].find(value => typeof value === "string" && value)
      : undefined;
    throw new ApiHttpError(response.status, typeof detail === "string" ? detail : undefined);
  }
  const payload: unknown = await response.json();
  const items = Array.isArray(payload) ? payload : record(payload) && Array.isArray(payload.items) ? payload.items : [];
  return items.flatMap(item => {
    const normalized = normalizeDrawingListItem(item);
    return normalized ? [normalized] : [];
  });
}

const publicErrors: Record<string, string> = {
  TimeoutError: "Час обробки вичерпано. Спробуйте зберегти кожен поверх окремим DXF і завантажити його знову.",
  MemoryError: "Для обробки забракло пам’яті. Видаліть зайві штриховки або розділіть креслення за поверхами.",
  LayerNotFoundError: "У DXF немає шару FIRE_ROOMS. Перевірте шари креслення.",
  NoValidContoursError: "На шарі FIRE_ROOMS не знайдено замкнених контурів приміщень.",
  CADParsingError: "Не вдалося прочитати DXF. Перевірте формат і вміст файла.",
  "No rooms found for this drawing": "Приміщень не знайдено. Спочатку виконайте обробку креслення.",
  "No fire safety rules available": "Правила розміщення недоступні. Зверніться до адміністратора.",
  "Drawing processing failed; reprocess before placement": "Остання обробка завершилася помилкою. Повторіть обробку перед розміщенням.",
  "Drawing processing failed; reprocess before confirming rooms": "Остання обробка завершилася помилкою. Повторіть обробку перед підтвердженням приміщень.",
  "Drawing processing failed; reprocess before editing rooms": "Остання обробка завершилася помилкою. Повторіть обробку перед редагуванням приміщень.",
  "Drawing file upload is not completed": "Завантаження файлу не завершено. Завантажте DXF-файл ще раз.",
};

// Persisted errorMessage may contain raw backend exceptions. Only known public
// messages cross this boundary; SQL, storage paths and tokens must never render.
export function processingErrorMessage(message: unknown): string {
  if (typeof message === "string") {
    if (Object.hasOwn(publicErrors, message)) return publicErrors[message];
    if (Object.values(publicErrors).includes(message)) return message;
  }
  return "Не вдалося обробити креслення. Спробуйте ще раз або зверніться до адміністратора.";
}

export function drawingErrorMessage(error: unknown): string {
  if (error instanceof ApiAuthenticationError || error instanceof ApiHttpError && error.statusCode === 401)
    return "Сеанс завершився. Увійдіть у свій обліковий запис знову.";
  if (error instanceof ApiHttpError) {
    if (error.detail && Object.hasOwn(publicErrors, error.detail)) return publicErrors[error.detail];
    if (error.statusCode === 408 || error.statusCode === 504)
      return "Сервер не відповів вчасно. Оновіть стан креслення перед повторною спробою. Якщо проблема повториться, розділіть DXF за поверхами.";
    if (error.statusCode === 413) return "Файл завеликий для сервера. Спробуйте розділити креслення за поверхами.";
    if (error.statusCode === 403) return "У вас немає доступу до цього креслення.";
    if (error.statusCode === 404) return "Креслення або задачу обробки не знайдено.";
    if (error.statusCode === 409) return "Обробку вже запущено. Оновіть стан креслення.";
    if (error.statusCode === 400 || error.statusCode === 422) return "Сервер не дозволив обробку або розміщення. Перевірте контури, типи, висоти та підтвердження приміщень.";
    if (error.statusCode === 501) return "Обробка ще недоступна. Спробуйте пізніше.";
    if (error.statusCode >= 500) return "Сервер не зміг виконати запит. Оновіть стан креслення або спробуйте пізніше.";
  }
  if (error instanceof ApiConfigurationError) return "З’єднання з API не налаштовано.";
  if (error instanceof DrawingFileError) return error.message;
  return "Не вдалося отримати дані. Перевірте з’єднання та спробуйте ще раз.";
}

export function isDrawingResult(data: DrawingResponse): data is DrawingResultView {
  return "drawing" in data;
}

export function drawingMetadata(data: DrawingResponse) {
  return isDrawingResult(data) ? data.drawing : data;
}

async function request(path: string, signal?: AbortSignal, method = "GET"): Promise<unknown> {
  const response = await apiFetch(path, { method, signal, cache: "no-store" });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const detail = record(body) ? [body.error, body.detail, body.message].find(value => typeof value === "string" && Object.hasOwn(publicErrors, value)) : undefined;
    throw new ApiHttpError(response.status, typeof detail === "string" ? detail : undefined);
  }
  return response.json();
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";
const statuses = ["pending", "uploaded", "processing", "processed", "failed", "error"];

export function normalizeDrawingDetail(value: unknown, id: string): DrawingDetail {
  if (!record(value) || value.id !== id || typeof value.owner_id !== "string" ||
    typeof value.original_file_name !== "string" || !value.original_file_name ||
    typeof value.storage_path !== "string" || typeof value.created_at !== "string" ||
    !["mm", "m", "from_file"].includes(String(value.units)) || !statuses.includes(String(value.status)) ||
    ![value.source_download_url, value.source_download_url_expires_at].every(field => field == null || typeof field === "string"))
    throw new Error("Invalid drawing detail response.");
  return {
    id, ownerId: value.owner_id, originalFileName: value.original_file_name,
    storagePath: value.storage_path, createdAt: value.created_at,
    units: value.units as RequestedDrawingUnits, status: value.status as DrawingDetail["status"],
    sourceDownloadUrl: value.source_download_url as string | null | undefined,
    sourceDownloadUrlExpiresAt: value.source_download_url_expires_at as string | null | undefined,
  };
}

export function parseDrawingOperation(value: unknown, id: string, status: DrawingOperation["status"]): DrawingOperation | DrawingResultView {
  if (record(value) && "drawing" in value) {
    const result = parseDrawing(value, id);
    if (isDrawingResult(result)) return result;
  }
  if (!record(value) || value.drawing_id !== id || value.status !== status)
    throw new Error("Invalid drawing operation response.");
  return { drawingId: id, status, ...parsePlacementReport(value) };
}

const placementStatuses: readonly PlacementStatus[] = ["complete", "partial", "insufficient_data"];

/** Reads the optional placement report of POST /place. Missing or malformed parts are left out. */
export function parsePlacementReport(value: Record<string, unknown>): PlacementReport {
  const report: PlacementReport = {};
  if (typeof value.placement_status === "string" && placementStatuses.includes(value.placement_status as PlacementStatus))
    report.placementStatus = value.placement_status as PlacementStatus;
  if (typeof value.device_count === "number" && Number.isFinite(value.device_count))
    report.deviceCount = value.device_count;
  if (Array.isArray(value.skipped)) {
    const skippedTargets: SkippedPlacementTarget[] = [];
    report.placementIssues = value.skipped.flatMap((item): PlacementIssue[] => {
      if (!record(item) || typeof item.reason !== "string" || !item.reason) return [];
      const room = typeof item.name === "string" && item.name ? item.name : "Приміщення";
      const zone = typeof item.zone_name === "string" && item.zone_name ? ` — ${item.zone_name}` : "";
      const roomId = typeof item.room_id === "string" && item.room_id ? item.room_id : null;
      const zoneId = typeof item.zone_id === "string" && item.zone_id ? item.zone_id : null;
      const scope = typeof item.scope === "string" && item.scope ? item.scope : null;
      if (roomId || zoneId || scope) {
        skippedTargets.push({ roomId, zoneId, scope, reason: item.reason });
      }
      return [{ title: `${room}${zone}`, reason: item.reason }];
    });
    if (skippedTargets.length) report.skippedTargets = skippedTargets;
  }
  const warnings = operationWarnings(value);
  if (warnings.length) report.warnings = warnings;
  return report;
}

/**
 * Step warnings of POST /process (`exit_detection`) and POST /place (`manual_call_points`):
 * the step itself succeeded, but the engineer must know about the gap.
 */
function operationWarnings(value: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  const text = (candidate: unknown) => typeof candidate === "string" && candidate ? candidate : null;
  if (record(value.exit_detection)) {
    const warning = text(value.exit_detection.warning);
    if (warning) warnings.push(warning);
  }
  if (record(value.manual_call_points)) {
    const mcp = value.manual_call_points;
    const reason = mcp.status === "insufficient_data" ? text(mcp.reason) : null;
    for (const message of [reason, text(mcp.route_warning), text(mcp.warning)])
      if (message) warnings.push(`Ручні сповіщувачі: ${message}`);
  }
  // BIM-76: стан оповіщувачів окремо від димових сповіщувачів. «Сітку побудовано»
  // (placement_status) відділено від «правило підтверджено» (needs_review): крок
  // переведено з рівня звуку попередньо, тож навіть `complete` не означає, що
  // акустичне покриття перевірено.
  if (record(value.sounders)) {
    const s = value.sounders;
    const firstReason = Array.isArray(s.skipped) && record(s.skipped[0]) ? text(s.skipped[0].reason) : null;
    if (s.placement_status === "insufficient_data")
      warnings.push(`Оповіщувачі не розміщено${firstReason ? `: ${firstReason}` : ""}`);
    else if (s.placement_status === "partial")
      warnings.push("Оповіщувачі: розміщено не в усіх приміщеннях чи зонах");
    if (s.needs_review)
      warnings.push(
        "Оповіщувачі: крок розміщення попередній — переведення з рівня звуку не підтверджено, акустичне покриття не перевірено",
      );
  }
  return warnings;
}

/** A POST acknowledgement: neither a result (`drawing`) nor a job (`id`) nor a flat detail (`id`). */
function isOperation(value: ProcessingResponse | DrawingResponse): value is DrawingOperation {
  return !("drawing" in value) && !("id" in value) && "drawingId" in value;
}

/**
 * The placement report of a response: the acknowledgement of POST /process or /place,
 * or the report GET returns with a result (it is stored, so it survives a reload).
 * Accepts every shape a mutation or a query can hold (a job included); null when
 * there is nothing to show, i.e. neither a placement status nor a step warning.
 */
export function placementReport(source: ProcessingResponse | DrawingResponse | undefined): PlacementReport | null {
  if (!source) return null;
  const report = "drawing" in source ? source.placementReport : isOperation(source) ? source : undefined;
  if (!report || !(report.placementStatus || report.warnings?.length)) return null;
  const result: PlacementReport = {};
  if (report.placementStatus) result.placementStatus = report.placementStatus;
  if (report.deviceCount !== undefined) result.deviceCount = report.deviceCount;
  if (report.placementIssues) result.placementIssues = report.placementIssues;
  if (report.skippedTargets?.length) result.skippedTargets = report.skippedTargets;
  if (report.warnings?.length) result.warnings = report.warnings;
  return result;
}

export function parseDrawing(value: unknown, id: string): DrawingResponse {
  if (!record(value)) throw new Error("Invalid drawing response.");
  const drawing = record(value.drawing) ? value.drawing : value;
  const allowedStatuses = "drawing" in value ? ["pending", "uploaded", "processing", "processed", "error"] : statuses;
  if (drawing.id !== id || typeof drawing.originalFileName !== "string" || !allowedStatuses.includes(String(drawing.status)))
    throw new Error("Invalid drawing metadata.");
  if ("drawing" in value) {
    if (typeof drawing.ownerId !== "string" || typeof drawing.storagePath !== "string" || typeof drawing.createdAt !== "string" ||
      ![null, "mm", "m"].includes(drawing.resolvedUnits as string | null) ||
      !optionalString(drawing.errorMessage) ||
      ![value.downloadUrl, value.downloadUrlExpiresAt, value.sourceDownloadUrl, value.sourceDownloadUrlExpiresAt].every(optionalString) ||
      !Array.isArray(value.rooms) || !Array.isArray(value.devices) ||
      new Set(value.rooms.map(room => record(room) ? room.id : null)).size !== value.rooms.length ||
      new Set(value.devices.map(device => record(device) ? device.id : null)).size !== value.devices.length ||
      !value.rooms.every(room => record(room) && room.drawingId === id && typeof room.id === "string" &&
        (room.name === null || typeof room.name === "string") && (room.type === null || typeof room.type === "string") &&
        (room.height === null || typeof room.height === "number" && Number.isFinite(room.height) && room.height > 0) &&
        typeof room.area === "number" && Number.isFinite(room.area) && room.area >= 0 &&
        Array.isArray(room.polygon) && room.polygon.length >= 3 && room.polygon.every(validPoint)) ||
      !value.devices.every(device => record(device) && device.drawingId === id && typeof device.id === "string" &&
        (device.roomId === null || typeof device.roomId === "string") && typeof device.layer === "string" &&
        typeof device.type === "string" && device.type.length > 0 &&
        (device.ruleId === undefined || device.ruleId === null || typeof device.ruleId === "string" && device.ruleId.length > 0) && validPoint(device.position)))
      throw new Error("Invalid drawing result.");
    if ("placementReport" in value) {
      // The stored report is optional (null before the first placement): a missing
      // or malformed one is dropped instead of failing the whole result.
      const { placementReport: stored, ...contract } = value;
      const report = record(stored) ? parsePlacementReport(stored) : null;
      const useful = !!report && (!!report.placementStatus || !!report.warnings?.length);
      return (useful ? { ...contract, placementReport: report } : contract) as unknown as DrawingResponse;
    }
  }
  return value as unknown as DrawingResponse;
}

function optionalString(value: unknown): boolean {
  return value == null || typeof value === "string";
}

function validPoint(point: unknown): boolean {
  return record(point) && typeof point.x === "number" && Number.isFinite(point.x) && typeof point.y === "number" && Number.isFinite(point.y);
}

export function parseJob(value: unknown): ProcessingJob {
  if (!record(value) || typeof value.id !== "string" || typeof value.drawingId !== "string" ||
    !["queued", "processing", "completed", "failed"].includes(String(value.status)) ||
    !(value.errorMessage === null || typeof value.errorMessage === "string")) throw new Error("Invalid processing job.");
  return value as unknown as ProcessingJob;
}

export const drawingApi: DrawingApi = {
  async getDrawing(id, signal) {
    const value = await request(`${DRAWINGS_API_PATH}/${encodeURIComponent(id)}`, signal);
    return record(value) && "drawing" in value ? parseDrawing(value, id) : normalizeDrawingDetail(value, id);
  },
  async processDrawing(id, signal) {
    return parseDrawingOperation(await request(`${DRAWINGS_API_PATH}/${encodeURIComponent(id)}/process`, signal, "POST"), id, "processing");
  },
  async placeDrawing(id, signal) {
    return parseDrawingOperation(await request(`${DRAWINGS_API_PATH}/${encodeURIComponent(id)}/place`, signal, "POST"), id, "processed");
  },
};

export class DrawingFileError extends Error {}
export type DownloadKind = "source" | "result";

export function downloadLink(data: DrawingResponse, kind: DownloadKind, now = Date.now()): string {
  const url = kind === "result"
    ? isDrawingResult(data) ? data.downloadUrl : null
    : data.sourceDownloadUrl;
  const expires = kind === "result"
    ? isDrawingResult(data) ? data.downloadUrlExpiresAt : null
    : data.sourceDownloadUrlExpiresAt;
  if (!url) throw new DrawingFileError("Посилання на цей DXF ще недоступне. Оновіть дані та спробуйте знову.");
  if (!expires || !Number.isFinite(Date.parse(expires)) || Date.parse(expires) <= now + 5000)
    throw new DrawingFileError("Термін дії посилання завершився. Оновіть дані та спробуйте знову.");
  try {
    const protocol = new URL(url).protocol;
    if (!["https:", "http:"].includes(protocol) && !(protocol === "blob:" && isDrawingDemoEnabled())) throw new Error();
  } catch { throw new DrawingFileError("Посилання на файл некоректне."); }
  return url;
}

export async function fetchDrawingDownload(api: DrawingApi, id: string, kind: DownloadKind, signal?: AbortSignal) {
  // Always GET afresh; never use a cached signed link for a download.
  const data = await api.getDrawing(id, signal);
  const url = downloadLink(data, kind);
  const response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" });
  if (!response.ok) throw new DrawingFileError(response.status === 401 || response.status === 403
    ? "Посилання відхилено або воно протерміноване. Спробуйте завантажити ще раз."
    : "Не вдалося завантажити DXF. Спробуйте ще раз.");
  const blob = await response.blob();
  if (!blob.size) throw new DrawingFileError("Отримано порожній DXF-файл.");
  const original = drawingMetadata(data).originalFileName.replace(/[\\/]/g, "_");
  return { blob, fileName: kind === "source" ? original : `${original.replace(/\.dxf$/i, "")}-processed.dxf` };
}
