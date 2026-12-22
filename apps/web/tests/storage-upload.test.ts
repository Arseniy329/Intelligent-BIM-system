// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { StorageUploadError, uploadFileToSignedUrl } from "@/lib/storage-upload";

class MockXHR {
  static nextStatus = 200;
  static nextResponseText = "";
  status = 0;
  responseText = "";
  timeout = 0;
  upload = { addEventListener: vi.fn() };
  private listeners: Record<string, Array<() => void>> = {};

  addEventListener(event: string, cb: () => void) {
    (this.listeners[event] ??= []).push(cb);
  }
  open() {}
  setRequestHeader() {}
  abort() {}
  send() {
    this.status = MockXHR.nextStatus;
    this.responseText = MockXHR.nextResponseText;
    queueMicrotask(() => {
      for (const cb of this.listeners.load ?? []) cb();
    });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("classifies Supabase Storage HTTP 400 + JSON statusCode 409 as duplicate without leaking body", async () => {
  MockXHR.nextStatus = 400;
  MockXHR.nextResponseText = JSON.stringify({
    statusCode: "409",
    error: "Duplicate",
    message: "The resource already exists at secret/bucket/path",
  });
  vi.stubGlobal("XMLHttpRequest", MockXHR);

  let caught: unknown;
  try {
    await uploadFileToSignedUrl({
      url: "https://storage.example/upload/signed",
      file: new File(["DXF"], "plan.dxf"),
    });
  } catch (err) {
    caught = err;
  }

  expect(caught).toBeInstanceOf(StorageUploadError);
  const err = caught as StorageUploadError;
  expect(err.statusCode).toBe(400);
  expect(err.storageStatusCode).toBe(409);
  expect(err.isDuplicate).toBe(true);
  expect(err.isAuthExpired).toBe(false);
  expect(err.message).not.toContain("secret/bucket/path");
});

it("classifies Supabase Storage HTTP 400 + JSON statusCode 403 as expired auth", async () => {
  MockXHR.nextStatus = 400;
  MockXHR.nextResponseText = JSON.stringify({
    statusCode: "403",
    error: "InvalidJWT",
    message: "token expired",
  });
  vi.stubGlobal("XMLHttpRequest", MockXHR);

  let caught: unknown;
  try {
    await uploadFileToSignedUrl({
      url: "https://storage.example/upload/signed",
      file: new File(["DXF"], "plan.dxf"),
    });
  } catch (err) {
    caught = err;
  }

  expect(caught).toBeInstanceOf(StorageUploadError);
  const err = caught as StorageUploadError;
  expect(err.statusCode).toBe(400);
  expect(err.storageStatusCode).toBe(403);
  expect(err.isAuthExpired).toBe(true);
  expect(err.isDuplicate).toBe(false);
});
