import type { NormLookupResult } from "@bim/contracts";
import { apiFetch, ApiHttpError } from "@/lib/api";

export type { NormLookupResult } from "@bim/contracts";

export type NormLookupResponse = NormLookupResult;

export type RuleStatus =
  | "verified"
  | "needs_verification"
  | "pending"
  | string;

export interface Rule {
  id: string;
  rule: string;
  ruleId?: string;
  value: string;
  room_type?: string | null;
  room_height_min?: number | null;
  room_height_max?: number | null;
  document: string;
  clause: string;
  link?: string | null;
  status: RuleStatus;
  checked_at?: string | null;
}

export interface RulesResponse {
  items: Rule[];
  total?: number;
}

export const RULES_API_PATH = "/api/v1/rules";
export const NORMS_LOOKUP_API_PATH = "/api/v1/norms/lookup";

async function getErrorDetail(response: Response): Promise<string> {
  try {
    const data = (await response.json()) as Record<string, unknown>;
    if (typeof data?.detail === "string") {
      return data.detail;
    }
    if (typeof data?.message === "string") {
      return data.message;
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return "";
}

export function adaptRule(raw: unknown): Rule {
  const record = (raw ?? {}) as Record<string, unknown>;
  const code = record.ruleId ?? record.rule_id;
  let scope: string | null | undefined;
  if (Array.isArray(record.roomTypes) && record.roomTypes.every((type) => typeof type === "string")) {
    const tokens = record.roomTypes.map((type) => type.trim()).filter(Boolean);
    if (tokens.length > 0) {
      scope = tokens.join(", ");
    } else if (record.room_type === null) {
      scope = null;
    }
    // Empty `roomTypes: []` without explicit `room_type: null` stays `undefined` (not provided),
    // never promoted to a confirmed universal (`null`) rule.
  } else if (record.room_type === null || typeof record.room_type === "string") {
    scope = record.room_type;
  }
  return {
    id: String(record.id ?? ""),
    ruleId: typeof code === "string" ? code.trim() || undefined : undefined,
    rule: String(record.rule ?? record.name ?? ""),
    value: String(record.value ?? ""),
    room_type: scope,
    room_height_min: (record.room_height_min ?? null) as number | null,
    room_height_max: (record.room_height_max ?? null) as number | null,
    document: String(record.document ?? ""),
    clause: String(record.clause ?? ""),
    link: (record.link ?? record.sourceUrl ?? null) as string | null,
    status: String(record.status ?? record.verificationStatus ?? "") as RuleStatus,
    checked_at: (record.checked_at ?? null) as string | null,
  };
}

function toNormLookupResult(raw: unknown): NormLookupResult {
  const record = (raw ?? {}) as Record<string, unknown>;
  return {
    document: (record.document ?? null) as string | null,
    clause: (record.clause ?? null) as string | null,
    value: (record.value ?? null) as string | number | null,
    sourceUrl: (record.sourceUrl ?? null) as string | null,
    checkedAt: String(record.checkedAt ?? ""),
    status: record.status as NormLookupResult["status"],
    summary: String(record.summary ?? ""),
    rawSnippet: (record.rawSnippet ?? null) as string | null,
  };
}

/**
 * GET /api/v1/rules -> Promise<Rule[]>
 * Accepts either a bare array or a `{ items }` envelope.
 */
export async function fetchRules(signal?: AbortSignal): Promise<Rule[]> {
  const response = await apiFetch(RULES_API_PATH, {
    method: "GET",
    credentials: "include",
    headers: { Accept: "application/json" },
    signal,
  });

  if (!response.ok) {
    const detail = await getErrorDetail(response);
    throw new ApiHttpError(
      response.status,
      detail || `Не вдалося завантажити правила (HTTP ${response.status}).`,
    );
  }

  const data = (await response.json()) as unknown;
  if (Array.isArray(data)) {
    return data.map(adaptRule);
  }

  const items = (data as RulesResponse | null)?.items;
  if (Array.isArray(items)) {
    return items.map(adaptRule);
  }

  throw new Error("Некоректна відповідь каталогу правил.");
}

/**
 * POST /api/v1/norms/lookup -> Promise<NormLookupResult>
 */
export async function lookupNorm(
  query: string,
  signal?: AbortSignal,
): Promise<NormLookupResult> {
  const response = await apiFetch(NORMS_LOOKUP_API_PATH, {
    method: "POST",
    credentials: "include",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query }),
    signal,
  });

  if (!response.ok) {
    const detail = await getErrorDetail(response);
    throw new ApiHttpError(
      response.status,
      detail || `Не вдалося виконати пошук норм (HTTP ${response.status}).`,
    );
  }

  return toNormLookupResult(await response.json());
}
