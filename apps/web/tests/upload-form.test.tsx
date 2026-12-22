// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UploadForm } from "@/components/upload/upload-form";
import { StorageUploadError } from "@/lib/storage-upload";
import { ApiHttpError } from "@/lib/api";
import { drawingErrorMessage, processingErrorMessage } from "@/lib/drawing/drawing-api";

const { create, upload, push, toast } = vi.hoisted(() => ({
  create: vi.fn(), upload: vi.fn(), push: vi.fn(), toast: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/components/ui/error-toast-provider", () => ({ useErrorToast: () => ({ showErrorToast: toast }) }));
vi.mock("@/lib/api", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/api")>(), createDrawing: create }));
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
  create.mockResolvedValue({ drawing: { id: "example" }, upload: { url: "/signed", expiresInSeconds: 600 } });
});
afterEach(cleanup);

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
  render(<UploadForm />);
  select(120);
  fireEvent.click(submit());
  expect(await screen.findByText(/Помилка мережі/)).toBeVisible();
  expect(screen.queryByText(/secret path/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Спробувати знову" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/drawings/example"));
  expect(create).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledTimes(2);
});
