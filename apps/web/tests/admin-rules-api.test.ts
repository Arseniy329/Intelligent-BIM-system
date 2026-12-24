import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchRules,
  getRulesImportErrorMessage,
  importRulesCsv,
} from "@/lib/api/rules";
import {
  ApiAuthenticationError,
  ApiConfigurationError,
  ApiHttpError,
} from "@/lib/api";

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { getSession } }),
}));

const SAMPLE_CSV = [
  "rule_id,name,device_type,document,clause,conditions,value,value_kind,room_types,min_height_m,max_height_m,source_url,status,verification_status",
  'SMOKE_GRID_HEIGHT_3_5,Крок сітки димових сповіщувачів,smoke_detector,ДСТУ EN 54-14:2021,6.5.2,"{}",9,max_grid_spacing_m,"",,3.5,https://uas.gov.ua/,verified,verified',
].join("\n");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Rules & Import API Client (BIM-303)", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    getSession.mockResolvedValue({
      data: { session: { access_token: "admin-jwt-token" } },
      error: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("constructs literal URLs without doubling /api/v1 when NEXT_PUBLIC_API_URL has no prefix", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.bim.example");
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          total: 1,
          imported: 1,
          failed: 0,
          errors: [],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [], total: 0 }));

    await importRulesCsv(SAMPLE_CSV);
    await fetchRules();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0].toString()).toBe(
      "https://api.bim.example/api/v1/rules/import",
    );
    expect(fetchMock.mock.calls[1][0].toString()).toBe(
      "https://api.bim.example/api/v1/rules",
    );
  });

  it("constructs literal URLs with strictly one /api/v1 when NEXT_PUBLIC_API_URL already ends with /api/v1", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.bim.example/api/v1/");
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          total: 1,
          imported: 1,
          failed: 0,
          errors: [],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [], total: 0 }));

    await importRulesCsv(SAMPLE_CSV);
    await fetchRules();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0].toString()).toBe(
      "https://api.bim.example/api/v1/rules/import",
    );
    expect(fetchMock.mock.calls[1][0].toString()).toBe(
      "https://api.bim.example/api/v1/rules",
    );
  });

  it("sends raw UTF-8 CSV body with text/csv content type and Authorization header", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.bim.example");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        total: 2,
        imported: 1,
        failed: 1,
        errors: [
          {
            row: 2,
            rule_id: "BAD_RULE",
            messages: ["value має бути > 0"],
          },
        ],
      }),
    );

    const file = new File([SAMPLE_CSV], "rules.csv", { type: "text/csv" });
    const result = await importRulesCsv(file);

    expect(result).toEqual({
      total: 2,
      imported: 1,
      failed: 1,
      errors: [
        {
          row: 2,
          rule_id: "BAD_RULE",
          messages: ["value має бути > 0"],
        },
      ],
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url.toString()).toBe("https://api.bim.example/api/v1/rules/import");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(SAMPLE_CSV);
    expect(init.credentials).toBe("include");
    expect(init.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(init.headers.get("Accept")).toBe("application/json");
    expect(init.headers.get("Authorization")).toBe("Bearer admin-jwt-token");
  });

  it("surfaces HTTP 400/403/413/422 backend detail messages without swallowing errors", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.bim.example");

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: "Malformed CSV payload" }, 400),
    );
    await expect(importRulesCsv("bad")).rejects.toMatchObject({
      name: "ApiHttpError",
      statusCode: 400,
      detail: "Malformed CSV payload",
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: "Admin access required" }, 403),
    );
    await expect(importRulesCsv(SAMPLE_CSV)).rejects.toMatchObject({
      name: "ApiHttpError",
      statusCode: 403,
      detail: "Admin access required",
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ detail: "Payload too large" }, 413),
    );
    await expect(importRulesCsv(SAMPLE_CSV)).rejects.toMatchObject({
      name: "ApiHttpError",
      statusCode: 413,
      detail: "Payload too large",
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          detail: [{ msg: "Invalid encoding" }, { msg: "Unexpected field" }],
        },
        422,
      ),
    );
    await expect(importRulesCsv(SAMPLE_CSV)).rejects.toMatchObject({
      name: "ApiHttpError",
      statusCode: 422,
      detail: "Invalid encoding; Unexpected field",
    });
  });

  it("formats Ukrainian error messages for known error classes and HTTP statuses", () => {
    expect(getRulesImportErrorMessage(new ApiAuthenticationError())).toContain(
      "Сеанс завершився",
    );
    expect(getRulesImportErrorMessage(new ApiConfigurationError())).toContain(
      "API не налаштовано",
    );
    expect(
      getRulesImportErrorMessage(new ApiHttpError(403, "Admin access required")),
    ).toBe("Доступ заборонено. Потрібні права адміністратора.");
    expect(
      getRulesImportErrorMessage(new ApiHttpError(422, "Невалідний CSV")),
    ).toBe("Невалідний CSV");
    expect(
      getRulesImportErrorMessage(new ApiHttpError(413, "")),
    ).toContain("Файл завеликий");
  });

  it("preserves explicit null vs missing room_type semantics when adapting GET /api/v1/rules", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.bim.example");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        items: [
          {
            id: "r-general",
            rule: "Загальне правило",
            value: "9",
            room_type: null,
            document: "ДСТУ EN 54-14:2021",
            clause: "6.5.2",
            status: "verified",
          },
          {
            id: "r-missing",
            rule: "Правило без області",
            value: "5",
            document: "ДБН В.2.5-56:2014",
            clause: "Б.2",
            status: "needs_verification",
          },
          {
            id: "r-kitchen",
            rule: "Правило для кухні",
            value: "5",
            room_type: "kitchen",
            document: "ДБН В.2.5-56:2014",
            clause: "Б.1.4",
            status: "needs_verification",
          },
        ],
        total: 3,
      }),
    );

    const rules = await fetchRules();
    expect(rules[0].room_type).toBeNull();
    expect(rules[1].room_type).toBeUndefined();
    expect(rules[2].room_type).toBe("kitchen");
  });
});
