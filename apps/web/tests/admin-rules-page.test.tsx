// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AdminRulesPage from "@/app/admin/rules/page";
import AdminLayout from "@/app/admin/layout";
import { ErrorToastProvider } from "@/components/ui/error-toast-provider";
import type { CurrentUser } from "@/types/admin-user";

const { getSession, replaceMock, currentUserState } = vi.hoisted(() => ({
  getSession: vi.fn(),
  replaceMock: vi.fn(),
  currentUserState: {
    value: {
      data: undefined as CurrentUser | undefined,
      isLoading: false,
      isError: false,
      error: null as unknown,
      refetch: vi.fn(),
    },
  },
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ auth: { getSession } }),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: replaceMock,
    push: vi.fn(),
  }),
  usePathname: () => "/admin/rules",
}));

vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUserQuery: () => currentUserState.value,
}));

const INITIAL_RULES_RESPONSE = {
  items: [
    {
      id: "rule-general",
      rule: "Крок сітки димових сповіщувачів",
      value: "9",
      room_type: null,
      room_height_min: null,
      room_height_max: 3.5,
      document: "ДСТУ EN 54-14:2021",
      clause: "6.5.2, таблиця A.1",
      link: "https://uas.gov.ua/",
      status: "verified",
      checked_at: "2026-12-20T10:00:00Z",
    },
    {
      id: "rule-missing-scope",
      rule: "Правило без вказаного типу",
      value: "4.5",
      room_height_min: null,
      room_height_max: null,
      document: "ДБН В.2.5-56:2014",
      clause: "Додаток Б",
      link: null,
      status: "needs_verification",
      checked_at: null,
    },
    {
      id: "rule-kitchen",
      rule: "Тепловий сповіщувач на кухні",
      value: "5",
      room_type: "kitchen",
      room_height_min: null,
      room_height_max: 3.5,
      document: "ДБН В.2.5-56:2014",
      clause: "п. Б.1.4",
      link: "https://uas.gov.ua/",
      status: "needs_verification",
      checked_at: null,
    },
  ],
  total: 3,
};

const UPDATED_RULES_RESPONSE = {
  items: [
    ...INITIAL_RULES_RESPONSE.items,
    {
      id: "rule-new",
      rule: "Нове імпортоване правило",
      value: "30",
      room_type: null,
      room_height_min: null,
      room_height_max: null,
      document: "ДСТУ EN 54-14:2021",
      clause: "п. 6.6",
      link: "https://uas.gov.ua/692",
      status: "verified",
      checked_at: "2026-12-22T12:00:00Z",
    },
  ],
  total: 4,
};

const SAMPLE_CSV =
  "rule_id,name,device_type,document,clause,conditions,value,value_kind,room_types,min_height_m,max_height_m,source_url,status,verification_status\n" +
  "NEW_RULE,Нове імпортоване правило,manual_call_point,ДСТУ EN 54-14:2021,п. 6.6,{},30,max_grid_spacing_m,,,,https://uas.gov.ua/692,verified,verified\n";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ErrorToastProvider>{ui}</ErrorToastProvider>
    </QueryClientProvider>,
  );
}

describe("AdminRulesPage & RBAC (BIM-303)", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.bim.example");
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    replaceMock.mockReset();
    getSession.mockResolvedValue({
      data: { session: { access_token: "admin-token" } },
      error: null,
    });
    currentUserState.value = {
      data: { id: "admin-1", email: "admin@test.ua", role: "admin" },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    };
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("renders read-only rules table distinguishing null general, missing/not_provided, and specific room types without mutation controls", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(INITIAL_RULES_RESPONSE));

    renderWithProviders(<AdminRulesPage />);

    expect(
      await screen.findByText("Крок сітки димових сповіщувачів"),
    ).toBeInTheDocument();

    // Document, clause, and status visible
    expect(screen.getByText("ДСТУ EN 54-14:2021")).toBeInTheDocument();
    expect(screen.getByText("6.5.2, таблиця A.1")).toBeInTheDocument();
    expect(screen.getByText("Перевірено")).toBeInTheDocument();
    expect(screen.getAllByText("Треба перевірити")).toHaveLength(2);

    // Distinct room-type scopes
    const generalRow = document.querySelector('[data-rule-id="rule-general"]')!;
    expect(within(generalRow as HTMLElement).getByText("Усі типи приміщень")).toBeInTheDocument();

    const missingRow = document.querySelector('[data-rule-id="rule-missing-scope"]')!;
    expect(within(missingRow as HTMLElement).getByText("Не надано")).toBeInTheDocument();
    expect(
      within(missingRow as HTMLElement).getByText(
        "Область дії правила не надано; не застосовується автоматично.",
      ),
    ).toBeInTheDocument();
    expect(
      within(missingRow as HTMLElement).queryByText("Усі типи приміщень"),
    ).not.toBeInTheDocument();

    const kitchenRow = document.querySelector('[data-rule-id="rule-kitchen"]')!;
    expect(within(kitchenRow as HTMLElement).getByText(/Кухня/i)).toBeInTheDocument();

    // Strictly read-only: no edit/delete buttons anywhere in the rules table
    expect(screen.queryByRole("button", { name: /редагувати/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /видалити/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /зберегти/i })).not.toBeInTheDocument();
  });

  it("uploads CSV, displays exact imported count, and refreshes the read-only rules table", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(INITIAL_RULES_RESPONSE))
      .mockResolvedValueOnce(
        jsonResponse({
          total: 1,
          imported: 1,
          failed: 0,
          errors: [],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(UPDATED_RULES_RESPONSE));

    renderWithProviders(<AdminRulesPage />);

    expect(
      await screen.findByText("Крок сітки димових сповіщувачів"),
    ).toBeInTheDocument();

    const fileInput = screen.getByLabelText("CSV-файл правил");
    const file = new File([SAMPLE_CSV], "rules.csv", { type: "text/csv" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const submitButton = screen.getByTestId("import-rules-submit");
    expect(submitButton).toBeEnabled();
    fireEvent.click(submitButton);

    const resultBox = await screen.findByTestId("rules-import-result");
    expect(resultBox).toHaveTextContent("Імпорт завершено успішно");
    expect(resultBox).toHaveTextContent("Додано / оновлено: 1");
    expect(resultBox).toHaveTextContent("З помилками: 0");

    // Rules table refreshed automatically
    expect(
      await screen.findByText("Нове імпортоване правило"),
    ).toBeInTheDocument();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[1][0].toString()).toBe(
      "https://api.bim.example/api/v1/rules/import",
    );
    expect(fetchMock.mock.calls[2][0].toString()).toBe(
      "https://api.bim.example/api/v1/rules",
    );
  });

  it("displays per-row errors on partial import and still refreshes rules for inserted valid rows", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(INITIAL_RULES_RESPONSE))
      .mockResolvedValueOnce(
        jsonResponse({
          total: 3,
          imported: 1,
          failed: 2,
          errors: [
            {
              row: 2,
              rule_id: "BAD_VAL",
              messages: ["value має бути > 0"],
            },
            {
              row: 3,
              rule_id: "CONFLICT_V_NR",
              messages: [
                "конфлікт status (verified) і verification_status (needs_review)",
              ],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(UPDATED_RULES_RESPONSE));

    renderWithProviders(<AdminRulesPage />);
    await screen.findByText("Крок сітки димових сповіщувачів");

    const fileInput = screen.getByLabelText("CSV-файл правил");
    fireEvent.change(fileInput, {
      target: {
        files: [new File([SAMPLE_CSV], "partial.csv", { type: "text/csv" })],
      },
    });
    fireEvent.click(screen.getByTestId("import-rules-submit"));

    const resultBox = await screen.findByTestId("rules-import-result");
    expect(resultBox).toHaveTextContent(
      "Імпорт завершено з помилками в частині рядків",
    );
    expect(resultBox).toHaveTextContent("Додано / оновлено: 1");
    expect(resultBox).toHaveTextContent("З помилками: 2");
    expect(resultBox).toHaveTextContent(
      "1 — перший запис даних після заголовка",
    );

    const errorsTable = screen.getByTestId("rules-import-errors-table");
    expect(errorsTable).toHaveTextContent("Запис даних (без заголовка)");
    expect(errorsTable).toHaveTextContent("2");
    expect(errorsTable).toHaveTextContent("BAD_VAL");
    expect(errorsTable).toHaveTextContent("value має бути > 0");
    expect(errorsTable).toHaveTextContent("3");
    expect(errorsTable).toHaveTextContent("CONFLICT_V_NR");
    expect(errorsTable).toHaveTextContent(
      "конфлікт status (verified) і verification_status (needs_review)",
    );

    expect(
      await screen.findByText("Нове імпортоване правило"),
    ).toBeInTheDocument();
  });

  it("displays header-level error (row=0) with zero imported and does not refetch rules", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(INITIAL_RULES_RESPONSE))
      .mockResolvedValueOnce(
        jsonResponse({
          total: 1,
          imported: 0,
          failed: 1,
          errors: [
            {
              row: 0,
              rule_id: null,
              messages: ["Відсутні колонки: clause"],
            },
          ],
        }),
      );

    renderWithProviders(<AdminRulesPage />);
    await screen.findByText("Крок сітки димових сповіщувачів");

    const fileInput = screen.getByLabelText("CSV-файл правил");
    fireEvent.change(fileInput, {
      target: {
        files: [new File([SAMPLE_CSV], "missing-clause.csv", { type: "text/csv" })],
      },
    });
    fireEvent.click(screen.getByTestId("import-rules-submit"));

    const resultBox = await screen.findByTestId("rules-import-result");
    expect(resultBox).toHaveTextContent("Жодного правила не імпортовано");
    expect(resultBox).toHaveTextContent("Додано / оновлено: 0");
    expect(resultBox).toHaveTextContent("З помилками: 1");

    const errorsTable = screen.getByTestId("rules-import-errors-table");
    expect(errorsTable).toHaveTextContent("Файл (заголовок)");
    expect(errorsTable).toHaveTextContent("Відсутні колонки: clause");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("displays real HTTP 422/400 detail message without refreshing rules", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(INITIAL_RULES_RESPONSE))
      .mockResolvedValueOnce(
        jsonResponse({ detail: "Некоректне кодування CSV" }, 422),
      );

    renderWithProviders(<AdminRulesPage />);
    await screen.findByText("Крок сітки димових сповіщувачів");

    const fileInput = screen.getByLabelText("CSV-файл правил");
    fireEvent.change(fileInput, {
      target: {
        files: [new File([SAMPLE_CSV], "broken.csv", { type: "text/csv" })],
      },
    });
    fireEvent.click(screen.getByTestId("import-rules-submit"));

    const errorAlert = await screen.findByTestId("rules-import-error");
    expect(errorAlert).toHaveTextContent("Некоректне кодування CSV");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects non-CSV and empty files client-side before sending a request", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ items: [], total: 0 }));

    renderWithProviders(<AdminRulesPage />);
    expect(await screen.findByText("Каталог правил порожній")).toBeInTheDocument();

    const fileInput = screen.getByLabelText("CSV-файл правил");
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["{}"], "rules.json", { type: "application/json" })],
      },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Оберіть файл у форматі CSV (.csv).",
    );

    fireEvent.change(fileInput, {
      target: {
        files: [new File([""], "empty.csv", { type: "text/csv" })],
      },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Обраний файл порожній");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows admin navigation link and /admin/rules page for admin role", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(INITIAL_RULES_RESPONSE));

    renderWithProviders(
      <AdminLayout>
        <AdminRulesPage />
      </AdminLayout>,
    );

    expect(
      await screen.findByText("Крок сітки димових сповіщувачів"),
    ).toBeInTheDocument();

    const mainNav = screen.getByRole("navigation", {
      name: "Основна навігація",
    });
    const adminRulesLink = within(mainNav).getByRole("link", {
      name: "Норми й правила",
    });
    expect(adminRulesLink).toHaveAttribute("href", "/admin/rules");

    const adminTabs = screen.getByRole("navigation", {
      name: "Розділи панелі адміністратора",
    });
    expect(
      within(adminTabs).getByRole("link", { name: "Норми й правила" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("hides admin navigation link and blocks /admin/rules with 403 for engineer role", () => {
    currentUserState.value = {
      data: { id: "eng-1", email: "engineer@test.ua", role: "engineer" },
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    };

    renderWithProviders(
      <AdminLayout>
        <AdminRulesPage />
      </AdminLayout>,
    );

    // Header navigation must NOT expose admin links to engineers
    const mainNav = screen.getByRole("navigation", {
      name: "Основна навігація",
    });
    expect(
      within(mainNav).queryByRole("link", { name: "Норми й правила" }),
    ).not.toBeInTheDocument();
    expect(
      within(mainNav).queryByRole("link", { name: "Користувачі" }),
    ).not.toBeInTheDocument();

    // Direct URL access blocked with 403 screen and page content NOT mounted
    expect(screen.getByRole("alert")).toHaveTextContent(
      "403 — Доступ заборонено",
    );
    expect(
      screen.queryByTestId("rules-csv-dropzone"),
    ).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
