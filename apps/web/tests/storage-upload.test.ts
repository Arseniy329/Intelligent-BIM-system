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

it("ignores unknown totals and regressing byte events within one PUT", async () => {
  const xhr = new MockXHR();
  MockXHR.nextStatus = 200;
  vi.stubGlobal("XMLHttpRequest", class { constructor() { return xhr; } });
  const onProgress = vi.fn();
  const done = uploadFileToSignedUrl({
    url: "https://storage.example/upload/signed", file: new File(["1234567890"], "a.dxf"), onProgress,
  });
  const progress = xhr.upload.addEventListener.mock.calls[0][1];
  progress({ lengthComputable: false, loaded: 1, total: 0 });
  for (const loaded of [5, 3, 10]) progress({ lengthComputable: true, loaded, total: 10 });
  expect(onProgress.mock.calls).toEqual([[50, 5, 10], [99, 10, 10]]);
  await done;
  expect(onProgress).toHaveBeenLastCalledWith(100, 10, 10);
});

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
