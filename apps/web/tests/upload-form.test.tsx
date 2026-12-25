// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UploadForm } from "@/components/upload/upload-form";
import { StorageUploadError } from "@/lib/storage-upload";
import { ApiHttpError } from "@/lib/api";
import { drawingErrorMessage, processingErrorMessage } from "@/lib/drawing/drawing-api";

const { create, refreshUrl, completeUpload, upload, push, toast } = vi.hoisted(() => ({
  create: vi.fn(), refreshUrl: vi.fn(), completeUpload: vi.fn(), upload: vi.fn(), push: vi.fn(), toast: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/components/ui/error-toast-provider", () => ({ useErrorToast: () => ({ showErrorToast: toast }) }));
vi.mock("@/lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/api")>(),
  createDrawing: create,
  refreshDrawingUploadUrl: refreshUrl,
  completeDrawingUpload: completeUpload,
}));
vi.mock("@/lib/storage-upload", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/storage-upload")>(), uploadFileToSignedUrl: upload,
}));

const limit = 50 * 1024 * 1024;
function dxf(size: number) {
  return Object.defineProperty(new File(["DXF"], "plan.dxf"), "size", { value: size });
}
function select(size: number) {
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [dxf(size)] } });
}
const submit = () => screen.getByRole("button", { name: "Завантажити креслення" });
beforeEach(() => {
  vi.resetAllMocks();
  window.sessionStorage.clear();
  create.mockResolvedValue({
    drawing: { id: "example", status: "pending" },
    upload: { url: "/signed", path: "u/a/plan.dxf", expiresInSeconds: 600 },
  });
  refreshUrl.mockResolvedValue({
    drawing: { id: "example", status: "pending" },
    upload: { url: "/signed-refreshed", path: "u/a/plan.dxf", expiresInSeconds: 600 },
  });
  completeUpload.mockResolvedValue({ id: "example", status: "uploaded" });
});
afterEach(cleanup);

it.each([["plan.DXF", limit - 1], ["plan.dxf", limit]])("accepts %s at %i bytes", async (name, size) => {
  render(<UploadForm />);
  const file = Object.defineProperty(new File(["0\nEOF"], name), "size", { value: size });
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  fireEvent.click(submit());
  await waitFor(() => expect(push).toHaveBeenCalledOnce());
  expect(upload).toHaveBeenCalledWith(expect.objectContaining({ file }));
});

it.each([limit + 1, 62 * 1024 ** 2])("prevents all writes for %i bytes", size => {
  render(<UploadForm />);
  select(size);
  expect(submit()).toBeDisabled();
  expect(create).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
});

it.each([
  [400, "не дозволив"], [408, "вчасно"], [413, "завеликий"],
  [422, "не дозволив"], [500, "не зміг"], [501, "ще недоступна"],
  [502, "не зміг"], [503, "не зміг"], [504, "вчасно"],
] as const)("maps HTTP %i without disclosing details", (status, hint) => {
  const text = drawingErrorMessage(new ApiHttpError(status, "private stack"));
  expect(text).toContain(hint);
  expect(text).not.toContain("private");
});

it("ignores late create after unmount even when the transport ignores abort", async () => {
  let resolve!: (value: unknown) => void;
  create.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const view = render(<UploadForm />);
  select(123);
  const button = submit();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(create).toHaveBeenCalledOnce();
  const key = sessionStorage.key(0)!;
  expect(key).toBeTruthy();
  const attempt = sessionStorage.getItem(key);
  view.unmount();
  await act(async () => resolve({
    drawing: { id: "stale" }, upload: { url: "/old", path: "old", expiresInSeconds: 600 },
  }));
  expect(sessionStorage.getItem(key)).toEqual(attempt);
  expect(upload).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
});

it("keeps progress indeterminate without byte events and aborts the pending PUT on unmount", async () => {
  upload.mockImplementation(() => new Promise(() => {}));
  const view = render(<UploadForm />);
  select(120);
  const form = submit().closest("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  await waitFor(() => expect(upload).toHaveBeenCalledOnce());
  expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
  view.unmount();
  expect(upload.mock.calls[0][0].signal.aborted).toBe(true);
  expect(push).not.toHaveBeenCalled();
});

it("reconciles a lost complete response before attempting another PUT", async () => {
  completeUpload.mockRejectedValueOnce(new ApiHttpError(504));
  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  fireEvent.click(await screen.findByRole("button", { name: "Спробувати знову" }));
  await waitFor(() => expect(push).toHaveBeenCalledOnce());
  expect(completeUpload).toHaveBeenCalledTimes(2);
  expect(upload).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledOnce();
});

it("waits for confirmation after a successful PUT even with 100% transfer", async () => {
  upload.mockImplementation(({ onProgress }) => onProgress(100, 120, 120));
  completeUpload.mockReturnValue(new Promise(() => {}));
  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText("Підтверджуємо завантаження…")).toBeVisible();
  expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");
  expect(push).not.toHaveBeenCalled();
});

it("rejects oversized files before creating a record and clears a previous valid selection on drop", () => {
  render(<UploadForm />);
  select(limit + 1);
  expect(screen.getByText(/Файл завеликий.*PURGE/)).toBeVisible();
  select(limit);
  expect(submit()).toBeEnabled();
  fireEvent.drop(document.querySelector("[data-dropzone]")!, { dataTransfer: { files: [dxf(limit + 1)] } });
  expect(submit()).toBeDisabled();
  expect(create).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
});

it.each([33 * 1024 * 1024, limit])("displays actual progress for %i bytes before navigating", async size => {
  let finish!: () => void;
  upload.mockImplementation(({ onProgress }) => new Promise<void>(resolve => {
    finish = resolve;
    onProgress(45, size * 0.45, size);
  }));
  render(<UploadForm />);
  select(size);
  fireEvent.click(submit());
  expect(await screen.findByText(/Завантаження у сховище: 45%/)).toBeVisible();
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "45");
  expect(push).not.toHaveBeenCalled();
  await act(async () => finish());
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
});

it.each([413, 504])("explains storage HTTP %i and permits retry", async status => {
  upload.mockRejectedValue(new StorageUploadError("private detail", status));
  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(status === 413 ? /PURGE/ : /Час очікування/)).toBeVisible();
  expect(screen.queryByText(/private detail/)).toBeNull();
  expect(screen.getByRole("button", { name: "Спробувати знову" })).toBeEnabled();
  expect(push).not.toHaveBeenCalled();
});

it("keeps timeout guidance distinct from unknown server exceptions", () => {
  expect(drawingErrorMessage(new ApiHttpError(504))).toContain("Оновіть стан");
  expect(processingErrorMessage("TimeoutError")).toContain("Час обробки");
  expect(processingErrorMessage("private detail")).not.toContain("private detail");
});


it.each([["empty.dxf", ""], ["wrong.pdf", "PDF"]])("blocks invalid input %s", (name, body) => {
  render(<UploadForm />);
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File([body], name)] } });
  expect(screen.getByRole("alert")).toBeVisible();
  expect(submit()).toBeDisabled();
  expect(create).not.toHaveBeenCalled();
});

it("keeps a valid signed URL for network retry without exposing raw storage details", async () => {
  upload.mockRejectedValueOnce(new StorageUploadError("secret path")).mockResolvedValueOnce(undefined);
  completeUpload
    .mockRejectedValueOnce(new ApiHttpError(409, "Uploaded file not found in storage"))
    .mockResolvedValueOnce({ id: "example", status: "uploaded" });
  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Помилка мережі/)).toBeVisible();
  expect(screen.queryByText(/secret path/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Спробувати знову" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));
  expect(create).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledTimes(2);
  expect(completeUpload).toHaveBeenCalledWith("example", 120, expect.any(AbortSignal));
});

it("renews signed URL for the same drawing ID after Storage 403 instead of creating a duplicate", async () => {
  upload
    .mockRejectedValueOnce(new StorageUploadError("expired token", 403))
    .mockResolvedValueOnce(undefined);
  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Доступ до сховища втрачено/)).toBeVisible();
  expect(push).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Спробувати знову" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));

  expect(create).toHaveBeenCalledTimes(1);
  expect(refreshUrl).toHaveBeenCalledTimes(1);
  expect(refreshUrl).toHaveBeenCalledWith("example", expect.any(AbortSignal));
  expect(upload).toHaveBeenNthCalledWith(2, expect.objectContaining({ url: "/signed-refreshed" }));
  expect(completeUpload).toHaveBeenCalledWith("example", 120, expect.any(AbortSignal));
});

it("reuses clientUploadId across 504 on create and page reload to avoid duplicate drawings", async () => {
  create
    .mockRejectedValueOnce(new ApiHttpError(504, "Gateway Timeout"))
    .mockResolvedValueOnce({
      drawing: { id: "example", status: "pending" },
      upload: { url: "/signed", path: "u/a/plan.dxf", expiresInSeconds: 600 },
    });
  upload.mockResolvedValueOnce(undefined);

  const file = Object.defineProperty(new File(["DXF"], "plan.dxf", { lastModified: 1700000000000 }), "size", { value: 256 });
  const first = render(<UploadForm />);
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  fireEvent.click(submit());
  expect(await screen.findByText(/Час очікування/)).toBeVisible();
  const firstClientUploadId = create.mock.calls[0][0].clientUploadId;
  expect(firstClientUploadId).toBeTruthy();

  // Simulate full page reload by unmounting and remounting UploadForm
  first.unmount();
  render(<UploadForm />);
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } });
  fireEvent.click(submit());
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));

  expect(create).toHaveBeenCalledTimes(2);
  expect(create.mock.calls[1][0].clientUploadId).toBe(firstClientUploadId);
});

it("completes without re-uploading when previous PUT timed out after bytes already reached storage", async () => {
  upload.mockRejectedValueOnce(new StorageUploadError("timeout", 504));
  completeUpload.mockResolvedValueOnce({ id: "example", status: "uploaded" });

  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Час очікування/)).toBeVisible();
  expect(push).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Спробувати знову" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));

  expect(create).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(completeUpload).toHaveBeenCalledTimes(1);
});

it("does not navigate when complete-upload fails with 409 (bytes not verified in storage)", async () => {
  upload.mockResolvedValueOnce(undefined);
  completeUpload.mockRejectedValueOnce(new ApiHttpError(409, "Uploaded file not found in storage"));

  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Файл не підтверджено у сховищі/)).toBeVisible();
  expect(push).not.toHaveBeenCalled();
});

it("handles Supabase Storage HTTP 400 with body statusCode 409 (Duplicate) via complete-upload without overwrite", async () => {
  upload.mockRejectedValueOnce(
    new StorageUploadError("HTTP 400", 400, { storageStatusCode: 409, isDuplicate: true }),
  );
  completeUpload.mockResolvedValueOnce({ id: "example", status: "uploaded" });

  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));

  expect(create).toHaveBeenCalledTimes(1);
  expect(completeUpload).toHaveBeenCalledWith("example", 120, expect.any(AbortSignal));
});

it.each(["pending", "wrong-id", "conflict"])("does not replay an accepted PUT on ambiguous completion: %s", async outcome => {
  if (outcome === "conflict") completeUpload.mockRejectedValue(new ApiHttpError(409, "Uploaded file size mismatch"));
  else completeUpload.mockResolvedValue(outcome === "pending"
    ? { id: "example", status: "pending" } : { id: "another", status: "uploaded" });
  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  fireEvent.click(await screen.findByRole("button", { name: "Спробувати знову" }));
  await screen.findByRole("button", { name: "Спробувати знову" });
  expect(push).not.toHaveBeenCalled();
  expect(upload).toHaveBeenCalledOnce();
  expect(completeUpload).toHaveBeenCalledTimes(2);
});

it("handles already-accepted replay (upload: null) without re-uploading bytes", async () => {
  create.mockResolvedValueOnce({
    drawing: { id: "example", status: "uploaded", storagePath: "u/a/plan.dxf" },
    upload: null,
  });
  completeUpload.mockResolvedValueOnce({ id: "example", status: "uploaded" });

  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));

  expect(upload).not.toHaveBeenCalled();
  expect(completeUpload).toHaveBeenCalledWith("example", 120, expect.any(AbortSignal));
});

it("supports New Web + real Old API (status='uploaded' + signed URL -> 2xx PUT -> 404 Not Found complete)", async () => {
  // Real legacy API (8c6e1eb) returns status="uploaded" together with a non-empty signed URL.
  // UploadForm MUST still execute PUT (never skip PUT based on status alone).
  create.mockResolvedValueOnce({
    drawing: { id: "legacy-id", status: "uploaded", storagePath: "u/a/plan.dxf" },
    upload: { url: "/signed-legacy", path: "u/a/plan.dxf", expiresInSeconds: 3600 },
  });
  upload.mockResolvedValueOnce(undefined);
  completeUpload.mockRejectedValueOnce(new ApiHttpError(404, "Not Found"));

  const first = render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/legacy-id"));
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledWith(expect.objectContaining({ url: "/signed-legacy" }));
  first.unmount();

  // Negative 1: legacy API response + PUT 504 -> must NOT navigate
  push.mockClear();
  upload.mockClear();
  create.mockResolvedValueOnce({
    drawing: { id: "legacy-id", status: "uploaded", storagePath: "u/a/plan.dxf" },
    upload: { url: "/signed-legacy", path: "u/a/plan.dxf", expiresInSeconds: 3600 },
  });
  upload.mockRejectedValueOnce(new StorageUploadError("timeout", 504));
  const second = render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Час очікування/)).toBeVisible();
  expect(push).not.toHaveBeenCalled();
  second.unmount();

  // Negative 2: legacy API response + PUT 403 -> must NOT navigate
  push.mockClear();
  upload.mockClear();
  create.mockResolvedValueOnce({
    drawing: { id: "legacy-id", status: "uploaded", storagePath: "u/a/plan.dxf" },
    upload: { url: "/signed-legacy", path: "u/a/plan.dxf", expiresInSeconds: 3600 },
  });
  upload.mockRejectedValueOnce(new StorageUploadError("forbidden", 403));
  const third = render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Доступ до сховища втрачено/)).toBeVisible();
  expect(push).not.toHaveBeenCalled();
  third.unmount();

  // Negative 3: legacy API response + 2xx PUT + 404 "Drawing not found" -> must NOT navigate
  push.mockClear();
  upload.mockClear();
  create.mockResolvedValueOnce({
    drawing: { id: "legacy-id", status: "uploaded", storagePath: "u/a/plan.dxf" },
    upload: { url: "/signed-legacy", path: "u/a/plan.dxf", expiresInSeconds: 3600 },
  });
  upload.mockResolvedValueOnce(undefined);
  completeUpload.mockRejectedValueOnce(new ApiHttpError(404, "Drawing not found"));

  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Не вдалося підтвердити завантаження/)).toBeVisible();
  expect(screen.queryByText(/Не вдалося створити запис креслення/)).toBeNull();
  expect(push).not.toHaveBeenCalled();
});
