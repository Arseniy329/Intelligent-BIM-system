// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DrawingResult } from "@bim/contracts";
import example from "../../../packages/contracts/examples/drawing-result.json";
import { DrawingDetail } from "@/components/drawing/drawing-detail";
import type { DrawingViewerProps } from "@/components/drawing/drawing-viewer";
vi.mock("@/lib/drawing/plan-features-api", () => ({ planFeaturesApi: { zones: async () => [], exits: async () => [] } }));

const { viewer } = vi.hoisted(() => ({ viewer: vi.fn() }));
vi.mock("@/components/drawing/drawing-viewer", () => ({
  DrawingViewer: (props: DrawingViewerProps) => {
    viewer(props);
    return <div data-testid="viewer" data-source={props.url}>{props.workPanel}</div>;
  },
}));
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ auth: {
  getSession: async () => ({ data: { session: { access_token: "fixture-session" } } }),
} }) }));

const id = example.drawing.id;
const source = "https://storage.example/source.dxf";
const generated = "https://storage.example/result.dxf";
const expires = "2099-01-01T00:00:00Z";
const result: DrawingResult = {
  ...example as DrawingResult, sourceDownloadUrl: source, sourceDownloadUrlExpiresAt: expires,
  downloadUrl: generated, downloadUrlExpiresAt: expires,
};
const rooms: DrawingResult = { ...result, drawing: { ...result.drawing, status: "processing" }, devices: [], downloadUrl: null, downloadUrlExpiresAt: null };
const uploaded = {
  id, owner_id: result.drawing.ownerId, original_file_name: result.drawing.originalFileName,
  storage_path: result.drawing.storagePath, created_at: result.drawing.createdAt, units: "mm", status: "uploaded",
  source_download_url: source, source_download_url_expires_at: expires,
};
let current: unknown;
let calls: string[];
let client: QueryClient;
let placeFailure: number | null;
const fetchMock = vi.fn();
beforeEach(() => {
  current = uploaded;
  calls = [];
  placeFailure = null;
  viewer.mockClear();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example");
  fetchMock.mockReset().mockImplementation(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname.endsWith("/room-types")) return Response.json([{ code: "office", name: "Офіс", examples: [] }]);
    if (url.pathname.endsWith("/findings")) return Response.json([]);
    if (url.pathname.endsWith("/process")) { current = rooms; return Response.json({ drawing_id: id, status: "processing" }); }
    if (url.pathname.endsWith("/place")) {
      if (placeFailure) return Response.json({ detail: "private SQL diagnostic token=secret" }, { status: placeFailure });
      current = result;
      return Response.json({ drawing_id: id, status: "processed", result_path: "private/result.dxf" });
    }
    return Response.json(current);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { cleanup(); client.clear(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function mount() {
  return render(<QueryClientProvider client={client}><DrawingDetail id={id} /></QueryClientProvider>);
}

it("runs GET → process → GET rooms → place → GET devices without reloading the source", async () => {
  mount();
  await screen.findByRole("button", { name: "Обробити" });
  expect(calls).toEqual([`GET /api/v1/drawings/${id}`]);
  const canvas = screen.getByTestId("viewer");
  fireEvent.click(screen.getByRole("button", { name: "Обробити" }));
  await screen.findByText("Приміщень: 1 · Сповіщувачів: 0");
  expect(viewer.mock.lastCall?.[0]).toMatchObject({ rooms: rooms.rooms, devices: [], url: source });
  await waitFor(() => expect(screen.getByRole("button", { name: "Розмістити" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Розмістити" }));
  await screen.findByText("Приміщень: 1 · Сповіщувачів: 2");
  expect(viewer.mock.lastCall?.[0]).toMatchObject({ rooms: result.rooms, devices: result.devices, url: source });
  expect(screen.getByTestId("viewer")).toBe(canvas);
  await waitFor(() => expect(calls).toEqual([
    `GET /api/v1/drawings/${id}`, `POST /api/v1/drawings/${id}/process`, `GET /api/v1/drawings/${id}`,
    "GET /api/v1/room-types", `POST /api/v1/drawings/${id}/place`, `GET /api/v1/drawings/${id}`,
    `GET /api/v1/drawings/${id}/findings`,
  ]));
  await waitFor(() => expect(screen.getByRole("button", { name: "Оновити стан" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Оновити стан" }));
  await waitFor(() => expect(calls).toHaveLength(9));
  expect(calls.slice(-2)).toEqual([`GET /api/v1/drawings/${id}`, `GET /api/v1/drawings/${id}/findings`]);
  expect(viewer.mock.lastCall?.[0].rooms).toHaveLength(1);
  expect(viewer.mock.lastCall?.[0].devices).toHaveLength(2);
});

it("reopens results without POST and requires confirmation before replacing rooms", async () => {
  current = result;
  mount();
  await screen.findByText("Приміщень: 1 · Сповіщувачів: 2");
  expect(calls.every(call => call.startsWith("GET"))).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Обробити повторно" }));
  expect(screen.getByText(/перезапише приміщення/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Скасувати" }));
  await waitFor(() => expect(calls).toEqual([`GET /api/v1/drawings/${id}`, "GET /api/v1/room-types", `GET /api/v1/drawings/${id}/findings`]));
  fireEvent.click(screen.getByRole("button", { name: "Обробити повторно" }));
  fireEvent.click(screen.getByRole("button", { name: "Підтвердити повторну обробку" }));
  await screen.findByText("Приміщень: 1 · Сповіщувачів: 0");
  expect(screen.getByRole("button", { name: "Завантажити DXF результату" })).toBeDisabled();
});

it.each([400, 422, 500])("handles placement HTTP %s without leaking details or faking devices", async status => {
  current = rooms;
  placeFailure = status;
  mount();
  await screen.findByText("Приміщень: 1 · Сповіщувачів: 0");
  fireEvent.click(screen.getByRole("button", { name: "Розмістити" }));
  await screen.findByRole("alert");
  expect(document.body.textContent).not.toMatch(/SQL|secret|private/);
  expect(screen.getByText("Приміщень: 1 · Сповіщувачів: 0")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Завантажити DXF результату" })).toBeDisabled();
  expect(calls.filter(call => call.startsWith("POST"))).toHaveLength(1);
});

it("blocks duplicate process clicks and simultaneous placement", async () => {
  let finish!: (value: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  fetchMock.mockImplementationOnce(async () => Response.json(uploaded)).mockImplementationOnce(() => response);
  mount();
  const button = await screen.findByRole("button", { name: "Обробити" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByText(/Обробляємо DXF/)).toBeVisible();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("button", { name: "Розмістити" })).toBeDisabled();
  current = rooms;
  await act(async () => { finish(Response.json({ drawing_id: id, status: "processing" })); });
  await screen.findByText("Приміщень: 1 · Сповіщувачів: 0");
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
});

it("refreshes an expired download link through GET before fetching only the result", async () => {
  current = { ...result, downloadUrl: "https://storage.example/expired", downloadUrlExpiresAt: "2000-01-01T00:00:00Z" };
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const create = vi.fn(() => "blob:fixture-download");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() }));
  mount();
  const button = await screen.findByRole("button", { name: "Завантажити DXF результату" });
  current = result;
  fetchMock.mockImplementationOnce(async () => { calls.push("refresh download"); return Response.json(result); })
    .mockImplementationOnce(async (url, init) => {
      expect(url).toBe(generated);
      expect(init.headers).toBeUndefined();
      expect(init.credentials).toBe("omit");
      return new Response("generated fixture DXF");
    });
  fireEvent.click(button);
  await screen.findByText("DXF передано браузеру для збереження.");
  expect(calls).toContain("refresh download");
  expect(create).toHaveBeenCalledOnce();
});

it("does not place or report success for an empty room result", async () => {
  current = { ...rooms, rooms: [] };
  mount();
  await screen.findByText("Приміщень не знайдено.");
  expect(screen.getByRole("link", { name: "Як підготувати DXF" })).toHaveAttribute("href", "/dxf-guide");
  expect(screen.getByText("Немає кімнат для підтвердження.")).toBeVisible();
  expect(screen.queryByText(/Усі кімнати підтверджено|0 із 0 підтверджено/)).toBeNull();
  expect(screen.getByRole("button", { name: "Розмістити" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Завантажити DXF результату" })).toBeDisabled();
});

it("DR-02: blocks placement and room confirmation on stale confirmed rooms after failed reprocess (real API shape)", async () => {
  current = {
    ...rooms,
    drawing: { ...rooms.drawing, status: "error", errorMessage: "MemoryError" },
    rooms: rooms.rooms.map((r) => ({ ...r, confirmed: true, type: "office", height: 3 })),
  };
  mount();
  expect(await screen.findByText(/забракло пам’яті/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Розмістити" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Розмістити прилади" })).toBeNull();
  expect(screen.getByText("Помилка обробки. Підтвердження недоступне.")).toBeVisible();
  expect(screen.queryByText(/Усі кімнати підтверджено/)).toBeNull();
});

it("surfaces public MemoryError from POST /process and hides unknown internal details", async () => {
  let processDetail = "MemoryError";
  fetchMock.mockImplementation(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/process") && init?.method === "POST") {
      return Response.json({ detail: processDetail }, { status: 500 });
    }
    if (url.pathname.endsWith("/room-types")) return Response.json([{ code: "office", name: "Офіс", examples: [] }]);
    if (url.pathname.endsWith("/findings") || url.pathname.endsWith("/rules") || url.pathname.endsWith("/zones") || url.pathname.endsWith("/exits")) {
      return Response.json([]);
    }
    return Response.json(current);
  });
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Обробити" }));
  expect(await screen.findByText(/забракло пам’яті/)).toBeVisible();

  processDetail = "SECRET_SQL_ERROR_TOKEN";
  fireEvent.click(screen.getByRole("button", { name: "Обробити" }));
  expect(await screen.findByText(/Сервер не зміг виконати запит/)).toBeVisible();
  expect(screen.queryByText(/SECRET_SQL_ERROR_TOKEN/)).toBeNull();
});

it("DR-05: shows explicit «Повторити обробку» and «Замінити файл» recovery on failed drawing, retries process, handles retry errors, and invalidates cache", async () => {
  current = {
    ...rooms,
    drawing: {
      ...rooms.drawing,
      status: "error",
      errorMessage: "CADParsingError",
    },
    rooms: [],
    devices: [],
  };
  let processAttempt = 0;
  let resolveSecondRetry!: (value: Response) => void;
  fetchMock.mockImplementation(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname.endsWith("/findings")) return Response.json([]);
    if (url.pathname.endsWith("/process")) {
      processAttempt += 1;
      if (processAttempt === 1) {
        return Response.json({ detail: "Temporary backend error" }, { status: 500 });
      }
      return new Promise<Response>((resolve) => {
        resolveSecondRetry = resolve;
      });
    }
    return Response.json(current);
  });

  mount();

  const retryButton = await screen.findByRole("button", { name: "Повторити обробку" });
  expect(screen.getByText(/Не вдалося прочитати DXF/)).toBeInTheDocument();
  expect(screen.getByText(/«Замінити файл»/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Замінити файл" })).toHaveAttribute("href", "/upload");
  expect(screen.getByRole("link", { name: "Завантажити новий файл" })).toHaveAttribute("href", "/upload");

  // First retry fails with 500 -> shows error alert and invalidates detail query
  fireEvent.click(retryButton);
  await screen.findByText(/Сервер не зміг виконати запит/);
  await waitFor(() =>
    expect(calls.filter((c) => c === `GET /api/v1/drawings/${id}`).length).toBeGreaterThanOrEqual(2),
  );

  // Second retry shows pending state, then succeeds and refreshes rooms
  fireEvent.click(screen.getByRole("button", { name: "Повторити обробку" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Повторна обробка…" })).toBeDisabled(),
  );
  current = rooms;
  await act(async () => {
    resolveSecondRetry(Response.json({ drawing_id: id, status: "processing" }));
  });

  await screen.findByText("Приміщень: 1 · Сповіщувачів: 0");
  expect(screen.queryByRole("button", { name: "Повторити обробку" })).not.toBeInTheDocument();
});

it("reconciles a 504 through GET and restores the recovery action without another POST", async () => {
  current = { ...rooms, rooms: [], drawing: { ...rooms.drawing, status: "error", errorMessage: "TimeoutError" } };
  let posts = 0;
  fetchMock.mockImplementation(async (input: URL | string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts++;
      return Response.json({ detail: "private exception" }, { status: 504 });
    }
    const path = new URL(String(input)).pathname;
    calls.push(path);
    return Response.json(path.endsWith(id) ? current : []);
  });
  mount();
  const retry = await screen.findByRole("button", { name: "Повторити обробку" });
  fireEvent.click(retry);
  await screen.findByText(/Сервер не відповів вчасно/);
  await waitFor(() => expect(retry).toBeEnabled());
  expect(retry).toHaveFocus();
  expect(screen.queryByText(/Час обробки вичерпано/)).toBeNull();
  expect(screen.queryByText(/Приміщень: 0/)).toBeNull();
  expect(posts).toBe(1);
  expect(calls.filter(path => path.endsWith(id)).length).toBeGreaterThan(1);
  expect(screen.queryByText(/private exception/)).toBeNull();
});

it("DR-05 regression: requires reprocessing confirmation when failed drawing has saved rooms", async () => {
  current = {
    ...rooms,
    drawing: {
      ...rooms.drawing,
      status: "error",
      errorMessage: "CADParsingError",
    },
  };
  mount();

  const retryButton = await screen.findByRole("button", { name: "Повторити обробку" });
  expect(screen.getByText("Приміщень: 1 · Сповіщувачів: 0")).toBeInTheDocument();

  // Clicking «Повторити обробку» must open the confirmation dialog without sending POST /process
  fireEvent.click(retryButton);
  expect(screen.getByRole("group", { name: "Повторна обробка" })).toBeInTheDocument();
  expect(screen.getByText(/Повторна обробка перезапише приміщення/)).toBeInTheDocument();
  expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(0);

  expect(screen.getByRole("button", { name: "Скасувати" })).toHaveFocus();
  // Cancelling must send zero POST /process requests
  fireEvent.click(screen.getByRole("button", { name: "Скасувати" }));
  expect(retryButton).toHaveFocus();
  expect(screen.queryByRole("group", { name: "Повторна обробка" })).not.toBeInTheDocument();
  expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(0);

  // Re-open and confirm -> sends exactly one POST /process request
  fireEvent.click(screen.getByRole("button", { name: "Повторити обробку" }));
  current = rooms;
  fireEvent.click(screen.getByRole("button", { name: "Підтвердити повторну обробку" }));

  await waitFor(() =>
    expect(calls.filter((c) => c === `POST /api/v1/drawings/${id}/process`)).toHaveLength(1),
  );
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Повторити обробку" })).not.toBeInTheDocument(),
  );
});
