/**
 * Direct browser-to-Supabase Storage signed upload implementation.
 * Uploads binary file bytes via HTTP PUT using the signed upload URL.
 * Does not expose or log signed URLs or security tokens.
 */

export function getFullSignedUploadUrl(url: string): string {
  if (url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL?.replace(/\/+$/, "") || "";
  const path = url.startsWith("/") ? url : `/${url}`;
  return `${base}${path}`;
}

export type StorageUploadProgressCallback = (
  percent: number,
  loadedBytes: number,
  totalBytes: number,
) => void;

export type UploadFileToSignedUrlOptions = {
  url: string;
  file: File | Blob;
  onProgress?: StorageUploadProgressCallback;
  signal?: AbortSignal;
};

export class StorageUploadError extends Error {
  statusCode?: number;
  storageStatusCode?: number;
  isDuplicate: boolean;
  isAuthExpired: boolean;

  constructor(
    message: string,
    statusCode?: number,
    options?: { storageStatusCode?: number; isDuplicate?: boolean; isAuthExpired?: boolean },
  ) {
    super(message);
    this.name = "StorageUploadError";
    this.statusCode = statusCode;
    this.storageStatusCode = options?.storageStatusCode;
    this.isDuplicate = options?.isDuplicate ?? statusCode === 409;
    this.isAuthExpired = options?.isAuthExpired ?? (statusCode === 401 || statusCode === 403);
  }
}

function classifyStorageErrorResponse(
  httpStatus: number,
  responseText: string,
): { storageStatusCode?: number; isDuplicate: boolean; isAuthExpired: boolean } {
  let bodyStatusCode: number | undefined;
  let bodyError = "";
  let bodyMessage = "";

  if (responseText) {
    try {
      const parsed: unknown = JSON.parse(responseText);
      if (parsed && typeof parsed === "object") {
        const rec = parsed as Record<string, unknown>;
        const rawCode = rec.statusCode ?? rec.status_code;
        if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
          bodyStatusCode = rawCode;
        } else if (typeof rawCode === "string" && /^\d+$/.test(rawCode)) {
          bodyStatusCode = Number(rawCode);
        }
        if (typeof rec.error === "string") bodyError = rec.error.toLowerCase();
        if (typeof rec.message === "string") bodyMessage = rec.message.toLowerCase();
      }
    } catch {
      // Non-JSON error body; fall back to transport HTTP status only.
    }
  }

  // Supabase Storage standard uploads may return transport HTTP 400 with
  // JSON body {"statusCode":"409","error":"Duplicate","message":"The resource already exists"}
  // or {"statusCode":"403",...} for expired/invalid upload tokens.
  const isDuplicate =
    httpStatus === 409 ||
    (httpStatus === 400 &&
      (bodyStatusCode === 409 ||
        bodyError === "duplicate" ||
        bodyMessage.includes("already exists")));

  const isAuthExpired =
    httpStatus === 401 ||
    httpStatus === 403 ||
    (httpStatus === 400 && (bodyStatusCode === 401 || bodyStatusCode === 403));

  return { storageStatusCode: bodyStatusCode, isDuplicate, isAuthExpired };
}

export function uploadFileToSignedUrl({
  url,
  file,
  onProgress,
  signal,
}: UploadFileToSignedUrlOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Upload aborted", "AbortError"));
      return;
    }

    const targetUrl = getFullSignedUploadUrl(url);
    const xhr = new XMLHttpRequest();

    const handleAbort = () => {
      xhr.abort();
      reject(new DOMException("Upload aborted", "AbortError"));
    };

    if (signal) {
      signal.addEventListener("abort", handleAbort, { once: true });
    }

    if (xhr.upload && onProgress) {
      let lastLoaded = 0;
      let lastPercent = 0;
      xhr.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable && event.total > 0) {
          const percent = Math.min(99, Math.floor((event.loaded / event.total) * 100));
          if (event.loaded < lastLoaded || percent < lastPercent || signal?.aborted) return;
          lastLoaded = event.loaded;
          lastPercent = percent;
          onProgress(percent, event.loaded, event.total);
        }
      });
    }

    xhr.addEventListener("load", () => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        if (onProgress) {
          onProgress(100, file.size, file.size);
        }
        resolve();
      } else {
        const errorMessage = `Не вдалося завантажити файл у сховище (HTTP ${xhr.status}).`;
        const classified = classifyStorageErrorResponse(xhr.status, xhr.responseText || "");
        reject(new StorageUploadError(errorMessage, xhr.status, classified));
      }
    });

    xhr.addEventListener("error", () => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }
      reject(
        new StorageUploadError(
          "Мережева помилка під час передачі файлу у сховище. Перевірте підключення до інтернету.",
        ),
      );
    });

    xhr.addEventListener("abort", () => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }
      reject(new DOMException("Upload aborted", "AbortError"));
    });

    xhr.addEventListener("timeout", () => {
      signal?.removeEventListener("abort", handleAbort);
      reject(new StorageUploadError("Час очікування завантаження вичерпано.", 408));
    });

    xhr.open("PUT", targetUrl);
    xhr.timeout = 10 * 60 * 1000; // Transfer only. Server processing is a separate request.
    // DXF files usually have application/dxf or application/octet-stream
    xhr.setRequestHeader("Content-Type", file.type || "application/dxf");
    xhr.send(file);
  });
}
