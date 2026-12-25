"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  BookOpen,
  Loader2,
  Upload,
  X,
} from "lucide-react";
import type { RequestedDrawingUnits } from "@bim/contracts";

import {
  createDrawing,
  refreshDrawingUploadUrl,
  completeDrawingUpload,
  ApiAuthenticationError,
  ApiConfigurationError,
  ApiHttpError,
} from "@/lib/api";
import { uploadFileToSignedUrl, StorageUploadError } from "@/lib/storage-upload";

const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MiB (52,428,800 bytes)

const sizeError = "Файл завеликий: максимум 50 МБ. Спробуйте виконати PURGE в AutoCAD, видалити штриховки або зберегти кожен поверх окремим файлом.";
const uploadTimeout = "Час очікування завантаження вичерпано. Перевірте з’єднання та спробуйте ще раз.";

type UploadStep = "idle" | "creating" | "uploading" | "confirming" | "success" | "error";

type CachedDrawingUpload = {
  clientUploadId: string;
  drawingId: string;
  uploadUrl: string;
  path: string;
  fileName: string;
  fileSize: number;
  lastModified: number;
  units: RequestedDrawingUnits;
  expiresAt: number;
  needsUrlRefresh?: boolean;
  putUncertain?: boolean;
  putAccepted?: boolean;
};

type PersistedUploadAttempt = {
  clientUploadId: string;
  drawingId?: string;
  path?: string;
};

function isLegacyMissingEndpoint(err: unknown): boolean {
  return (
    err instanceof ApiHttpError &&
    (err.statusCode === 405 ||
      (err.statusCode === 404 && (!err.detail || err.detail === "Not Found")))
  );
}

const UPLOAD_ATTEMPT_STORAGE_PREFIX = "bim:upload-attempt:";

function attemptStorageKey(file: File, units: RequestedDrawingUnits): string {
  return `${UPLOAD_ATTEMPT_STORAGE_PREFIX}${file.name}:${file.size}:${file.lastModified}:${units}`;
}

function generateUploadId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function readPersistedAttempt(file: File, units: RequestedDrawingUnits): PersistedUploadAttempt | null {
  try {
    const raw = window.sessionStorage.getItem(attemptStorageKey(file, units));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedUploadAttempt>;
    if (typeof parsed.clientUploadId === "string" && parsed.clientUploadId) {
      return {
        clientUploadId: parsed.clientUploadId,
        drawingId: typeof parsed.drawingId === "string" && parsed.drawingId ? parsed.drawingId : undefined,
        path: typeof parsed.path === "string" && parsed.path ? parsed.path : undefined,
      };
    }
  } catch {
    // Ignore storage errors (private mode / SSR)
  }
  return null;
}

function writePersistedAttempt(file: File, units: RequestedDrawingUnits, attempt: PersistedUploadAttempt): void {
  try {
    // Never persist signed URLs or tokens — only the logical attempt & drawing ID.
    window.sessionStorage.setItem(attemptStorageKey(file, units), JSON.stringify(attempt));
  } catch {
    // Ignore storage errors
  }
}

function clearPersistedAttempt(file: File, units: RequestedDrawingUnits): void {
  try {
    window.sessionStorage.removeItem(attemptStorageKey(file, units));
  } catch {
    // Ignore storage errors
  }
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 Б";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function validateDxfFile(file: File): string | null {
  if (!/\.dxf$/i.test(file.name)) {
    return "Непідтримуваний формат файлу. Будь ласка, виберіть файл із розширенням .dxf.";
  }
  if (file.size === 0) {
    return "Вибраний файл порожній (0 байтів). Будь ласка, виберіть коректний DXF-файл.";
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return sizeError;
  }
  return null;
}

export function UploadForm() {
  const router = useRouter();

  const [file, setFile] = useState<File | null>(null);
  const [units, setUnits] = useState<RequestedDrawingUnits>("mm");
  const [step, setStep] = useState<UploadStep>("idle");
  const [progress, setProgress] = useState<number>(0);
  const [loadedBytes, setLoadedBytes] = useState<number>(0);
  const [totalBytes, setTotalBytes] = useState<number>(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [cachedUpload, setCachedUpload] = useState<CachedDrawingUpload | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const isBusy = step === "creating" || step === "uploading" || step === "confirming" || step === "success";
  const indefinite = step === "creating" || step === "confirming" || (step === "uploading" && !totalBytes);

  // Clean up any ongoing upload on unmount
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  const handleSelectFile = useCallback((selectedFile: File) => {
    const validationError = validateDxfFile(selectedFile);
    if (validationError) {
      setFile(null);
      setCachedUpload(null);
      setStep("idle");
      setErrorMessage(validationError);
      return;
    }

    setErrorMessage(null);
    setFile(selectedFile);
    setCachedUpload(null);
    setStep("idle");
    setProgress(0);
    setLoadedBytes(0);
    setTotalBytes(0);
  }, []);

  const handleRemoveFile = useCallback(() => {
    if (isBusy) return;
    setFile(null);
    setErrorMessage(null);
    setCachedUpload(null);
    setStep("idle");
    setProgress(0);
    setLoadedBytes(0);
    setTotalBytes(0);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }, [isBusy]);

  const handleUnitsChange = (newUnits: RequestedDrawingUnits) => {
    if (isBusy) return;
    setUnits(newUnits);
    // Invalidate cached upload if units change because drawing metadata depends on units
    setCachedUpload(null);
  };

  // Drag-and-drop event handlers
  const handleDragEnter = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (isBusy) return;
    dragCounterRef.current += 1;
    if (event.dataTransfer.items && event.dataTransfer.items.length > 0) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (isBusy) return;
    dragCounterRef.current -= 1;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      setIsDragging(false);
    }
  };

  const handleDragOver = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (isBusy) return;
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (isBusy) return;
    dragCounterRef.current = 0;
    setIsDragging(false);

    const droppedFiles = event.dataTransfer.files;
    if (!droppedFiles || droppedFiles.length === 0) return;

    if (droppedFiles.length > 1) {
      const msg = "Будь ласка, перетягніть лише один файл за раз.";
      setErrorMessage(msg);
      return;
    }

    handleSelectFile(droppedFiles[0]);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();

    if (isBusy || abortControllerRef.current) return;

    if (!file) {
      const msg = "Будь ласка, виберіть DXF-файл для завантаження.";
      setErrorMessage(msg);
      return;
    }

    const validationError = validateDxfFile(file);
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }

    setErrorMessage(null);

    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    let activeCache: CachedDrawingUpload | null =
      cachedUpload &&
      cachedUpload.fileName === file.name &&
      cachedUpload.fileSize === file.size &&
      cachedUpload.lastModified === file.lastModified &&
      cachedUpload.units === units
        ? cachedUpload
        : null;

    const finishSuccess = (drawingId: string) => {
      abortController.signal.throwIfAborted();
      setProgress(100);
      setStep("success");
      setCachedUpload(null);
      clearPersistedAttempt(file, units);
      router.push(`/drawings/${drawingId}`);
    };

    let confirming = false;
    const verifyUpload = async (drawingId: string) => {
      abortController.signal.throwIfAborted();
      setStep("confirming");
      confirming = true;
      const confirmed = await completeDrawingUpload(drawingId, file.size, abortController.signal);
      if (confirmed.id !== drawingId || !["uploaded", "processing", "processed"].includes(confirmed.status)) {
        throw new ApiHttpError(409);
      }
    };

    try {
      const persisted = readPersistedAttempt(file, units);
      const clientUploadId = activeCache?.clientUploadId ?? persisted?.clientUploadId ?? generateUploadId();
      writePersistedAttempt(file, units, {
        clientUploadId,
        drawingId: activeCache?.drawingId ?? persisted?.drawingId,
        path: activeCache?.path ?? persisted?.path,
      });

      let targetDrawingId = activeCache?.drawingId ?? persisted?.drawingId ?? "";
      let targetUploadUrl = activeCache?.uploadUrl ?? "";
      let targetPath = activeCache?.path ?? persisted?.path ?? "";
      let alreadyUploaded = false;

      // If a previous PUT failed uncertainly (network/timeout), check if bytes
      // already landed in Storage before re-uploading or issuing a new URL.
      if (targetDrawingId && (activeCache?.putUncertain || activeCache?.putAccepted)) {
        try {
          await verifyUpload(targetDrawingId);
          finishSuccess(targetDrawingId);
          return;
        } catch (verifyErr: unknown) {
          if (verifyErr instanceof DOMException && verifyErr.name === "AbortError") {
            throw verifyErr;
          }
          // Never rewrite an immutable object after Storage accepted the bytes.
          if (activeCache.putAccepted) throw verifyErr;
          if (
            !(verifyErr instanceof ApiHttpError && verifyErr.statusCode === 409 &&
              verifyErr.detail === "Uploaded file not found in storage") &&
            !isLegacyMissingEndpoint(verifyErr)
          ) {
            throw verifyErr;
          }
        }
      }

      // Step 1: Ensure drawing record & valid signed upload URL for this logical attempt
      const now = Date.now();
      const hasValidSignedUrl =
        Boolean(targetDrawingId) &&
        Boolean(targetUploadUrl) &&
        !activeCache?.needsUrlRefresh &&
        (activeCache?.expiresAt ?? 0) > now + 60_000;

      if (!hasValidSignedUrl) {
        confirming = false;
        setStep("creating");
        setProgress(0);
        setLoadedBytes(0);
        setTotalBytes(0);

        let shouldCreateDrawing = !targetDrawingId;

        if (targetDrawingId) {
          // Renew write-once signed URL for the SAME pending drawing ID and storage path
          try {
            const refreshed = await refreshDrawingUploadUrl(targetDrawingId, abortController.signal);
            abortController.signal.throwIfAborted();
            if (refreshed.drawing.id !== targetDrawingId) throw new ApiHttpError(409);
            targetUploadUrl = refreshed.upload?.url ?? "";
            targetPath = refreshed.upload?.path ?? refreshed.drawing.storagePath;
            // Only treat as already accepted when the server explicitly returns no upload URL
            // (new contract: upload: null). Never treat status alone as proof of uploaded bytes.
            alreadyUploaded = !refreshed.upload || !refreshed.upload.url;

            activeCache = {
              clientUploadId,
              drawingId: targetDrawingId,
              uploadUrl: targetUploadUrl,
              path: targetPath,
              fileName: file.name,
              fileSize: file.size,
              lastModified: file.lastModified,
              units,
              expiresAt: refreshed.upload
                ? Date.now() + refreshed.upload.expiresInSeconds * 1000
                : 0,
              needsUrlRefresh: false,
              putUncertain: false,
            };
            setCachedUpload(activeCache);
            writePersistedAttempt(file, units, { clientUploadId, drawingId: targetDrawingId, path: targetPath });
          } catch (refreshErr: unknown) {
            if (refreshErr instanceof ApiHttpError && refreshErr.statusCode === 409) {
              // Drawing already has bytes or is completed on the server; verify and navigate.
              await verifyUpload(targetDrawingId);
              finishSuccess(targetDrawingId);
              return;
            }
            if (isLegacyMissingEndpoint(refreshErr)) {
              // Transitional rollout: New Web talking to Old API that lacks /upload-url.
              shouldCreateDrawing = true;
            } else {
              throw refreshErr;
            }
          }
        }

        if (shouldCreateDrawing) {
          // Idempotent create: sends client_upload_id so retrying after 504 returns the same row.
          // If the drawing is already accepted, server returns upload: null (no write capability).
          const response = await createDrawing(
            {
              fileName: file.name,
              units,
              clientUploadId,
            },
            abortController.signal,
          );

          abortController.signal.throwIfAborted();
          targetDrawingId = response.drawing.id;
          targetUploadUrl = response.upload?.url ?? "";
          targetPath = response.upload?.path ?? response.drawing.storagePath;
          // Legacy API returns status="uploaded" WITH a signed upload URL that still requires PUT.
          // New API returns upload: null ONLY when bytes are already accepted on the server.
          alreadyUploaded = !response.upload || !response.upload.url;

          if (!targetDrawingId || (!alreadyUploaded && !targetUploadUrl)) {
            throw new Error("Сервер повернув некоректні дані для завантаження файлу.");
          }

          activeCache = {
            clientUploadId,
            drawingId: targetDrawingId,
            uploadUrl: targetUploadUrl,
            path: targetPath,
            fileName: file.name,
            fileSize: file.size,
            lastModified: file.lastModified,
            units,
            expiresAt: response.upload
              ? Date.now() + response.upload.expiresInSeconds * 1000
              : 0,
            needsUrlRefresh: false,
            putUncertain: false,
          };
          setCachedUpload(activeCache);
          writePersistedAttempt(file, units, { clientUploadId, drawingId: targetDrawingId, path: targetPath });
        }
      }

      // Step 2: Upload selected file bytes directly from browser to Supabase Storage
      let putConfirmedByStorage = false;
      if (!alreadyUploaded) {
        abortController.signal.throwIfAborted();
        confirming = false;
        setStep("uploading");
        setProgress(0);
        setLoadedBytes(0);
        setTotalBytes(0);
        try {
          await uploadFileToSignedUrl({
            url: targetUploadUrl,
            file,
            signal: abortController.signal,
            onProgress: (pct, loaded, total) => {
              if (abortController.signal.aborted || confirming) return;
              setProgress(pct);
              setLoadedBytes(loaded);
              setTotalBytes(total);
            },
          });
          putConfirmedByStorage = true;
          // If the acknowledgement is lost, retry verification before another PUT.
          if (activeCache) setCachedUpload({ ...activeCache, putAccepted: true });
        } catch (uploadErr: unknown) {
          if (uploadErr instanceof StorageUploadError && uploadErr.isDuplicate) {
            if (activeCache) setCachedUpload({ ...activeCache, putAccepted: true });
            // Immutable storage path already holds bytes (Supabase may return HTTP 400 with
            // JSON statusCode "409" / error "Duplicate", or HTTP 409). Verify via complete-upload
            // instead of overwriting the accepted original.
            await verifyUpload(targetDrawingId);
            finishSuccess(targetDrawingId);
            return;
          }
          throw uploadErr;
        }
      }

      // Step 3: Verify bytes in Storage and transition drawing pending -> uploaded
      try {
        await verifyUpload(targetDrawingId);
      } catch (completeErr: unknown) {
        // Transitional rollout: New Web talking to Old API (404 "Not Found" / 405 on
        // /complete-upload) ONLY after Storage just returned 2xx for the PUT.
        if (!(putConfirmedByStorage && isLegacyMissingEndpoint(completeErr))) {
          throw completeErr;
        }
      }
      finishSuccess(targetDrawingId);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }

      if (abortController.signal.aborted) return;
      setStep("error");
      let message = "Під час завантаження сталася помилка. Спробуйте знову.";

      if (err instanceof ApiAuthenticationError) {
        message = "Для завантаження креслення необхідно увійти в систему.";
      } else if (err instanceof ApiConfigurationError) {
        message = "Помилка конфігурації API. Будь ласка, зверніться до адміністратора.";
      } else if ((err instanceof ApiHttpError || err instanceof StorageUploadError) && err.statusCode === 413) {
        message = sizeError;
      } else if ((err instanceof ApiHttpError || err instanceof StorageUploadError) &&
        (err.statusCode === 408 || err.statusCode === 504)) {
        if (err instanceof StorageUploadError && activeCache) {
          setCachedUpload({ ...activeCache, putUncertain: true });
        }
        message = confirming ? "Час очікування підтвердження вичерпано. Спробуйте ще раз." : uploadTimeout;
      } else if (err instanceof ApiHttpError) {
        if (err.statusCode === 401) message = "Сеанс завершився. Увійдіть знову.";
        else if (err.statusCode === 403) message = "Немає доступу до завантаження креслень. Зверніться до адміністратора.";
        else if (err.statusCode === 409) message = "Файл не підтверджено у сховищі. Повторіть завантаження.";
        else if (err.statusCode === 422) message = "Перевірте назву DXF-файлу та одиниці вимірювання.";
        else if (confirming) message = "Не вдалося підтвердити завантаження. Спробуйте ще раз.";
        else message = "Не вдалося створити запис креслення. Спробуйте ще раз пізніше.";
      } else if (err instanceof StorageUploadError) {
        if (err.isAuthExpired) {
          // Keep drawingId & storage path so retry renews the signed URL for the SAME drawing.
          if (activeCache) {
            setCachedUpload({ ...activeCache, uploadUrl: "", expiresAt: 0, needsUrlRefresh: true });
          }
          message = "Доступ до сховища втрачено. Повторіть завантаження, щоб отримати нове посилання.";
        } else {
          if (activeCache && (!err.statusCode || err.statusCode >= 500)) {
            setCachedUpload({ ...activeCache, putUncertain: true });
          }
          message = err.statusCode
            ? "Сховище не прийняло файл. Перевірте DXF і спробуйте ще раз."
            : "Помилка мережі. Перевірте з’єднання та повторіть завантаження.";
        }
      }

      setErrorMessage(message);
    } finally {
      abortControllerRef.current = null;
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="upload-card space-y-[var(--bim-spacing-6)]"
      aria-busy={isBusy}
    >
      {/* Upload card / dropzone */}
      <section
        aria-label="Вибір DXF-файлу"
        className="rounded-[var(--bim-radius-xl)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] p-[var(--bim-spacing-6)] sm:p-[var(--bim-spacing-8)] shadow-[var(--bim-shadow-sm)]"
      >
        <div className="upload-card-heading">
          <h2>Нове креслення</h2>
          <a href="/dxf-guide" target="_blank" rel="noopener noreferrer">
            <BookOpen size={16} aria-hidden="true" /> Як підготувати DXF
          </a>
        </div>
        <div data-dropzone data-dragging={isDragging} data-selected={!!file}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
          className={`flex ${isBusy ? "min-h-20" : "min-h-56"} flex-col items-center justify-center rounded-[var(--bim-radius-lg)] border-2 border-dashed p-[var(--bim-spacing-6)] text-center transition-colors ${
            isDragging
              ? "border-[var(--bim-color-brand-primary)] bg-[var(--bim-color-brand-primary-subtle)]"
              : file
                ? "border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)]"
                : "border-[var(--bim-color-border-strong)] bg-[var(--bim-color-surface-subtle)] hover:border-[var(--bim-color-brand-primary)]"
          }`}
        >
          {file && isBusy ? (
            <div className="flex w-full items-center gap-3 text-left">
              <FileText className="size-6 shrink-0 text-[var(--bim-color-brand-primary)]" aria-hidden="true" />
              <div className="min-w-0">
                <p className="break-all font-semibold">{file.name}</p>
                <p className="text-sm text-[var(--bim-color-text-secondary)]">{formatBytes(file.size)} · DXF</p>
              </div>
            </div>
          ) : file ? (
            <div className="flex w-full max-w-md flex-col items-center gap-[var(--bim-spacing-3)]">
              <div className="flex size-14 items-center justify-center rounded-[var(--bim-radius-full)] bg-[var(--bim-color-brand-primary-subtle)] text-[var(--bim-color-brand-primary)]">
                <FileText className="size-7" aria-hidden="true" />
              </div>

              <div className="min-w-0 text-center">
                <p className="break-all font-semibold text-[var(--bim-color-text-primary)]">
                  {file.name}
                </p>
                <p className="mt-1 text-sm text-[var(--bim-color-text-secondary)]">
                  {formatBytes(file.size)} з 50 МБ
                </p>
              </div>

              <div className="mt-[var(--bim-spacing-2)] flex flex-wrap justify-center gap-[var(--bim-spacing-2)]">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className="min-h-[var(--bim-size-control-md)] rounded-[var(--bim-radius-md)] border border-[var(--bim-color-button-secondary-border)] bg-[var(--bim-color-button-secondary-bg)] px-[var(--bim-spacing-4)] text-sm font-medium text-[var(--bim-color-button-secondary-text)] hover:bg-[var(--bim-color-button-secondary-hover-bg)] active:bg-[var(--bim-color-button-secondary-pressed-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bim-color-border-focus)] disabled:opacity-50 disabled:pointer-events-none transition-colors"
                >
                  Змінити файл
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleRemoveFile}
                  aria-label="Видалити вибраний файл"
                  className="inline-flex min-h-[var(--bim-size-control-md)] items-center gap-1.5 rounded-[var(--bim-radius-md)] border border-[var(--bim-color-border-default)] px-[var(--bim-spacing-3)] text-sm font-medium text-[var(--bim-color-text-secondary)] hover:bg-[var(--bim-color-surface-default)] hover:text-[var(--bim-color-semantic-error)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bim-color-border-focus)] disabled:opacity-50 disabled:pointer-events-none transition-colors"
                >
                  <X className="size-4" aria-hidden="true" />
                  Видалити
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-[var(--bim-spacing-3)]">
              <div className="flex size-14 items-center justify-center rounded-[var(--bim-radius-full)] bg-[var(--bim-color-surface-default)] text-[var(--bim-color-text-secondary)] shadow-[var(--bim-shadow-sm)]">
                <Upload className="size-7" aria-hidden="true" />
              </div>

              <div>
                <p className="text-base font-semibold text-[var(--bim-color-text-primary)]">
                  {isDragging
                    ? "Відпустіть файл для завантаження"
                    : "Перетягніть DXF-файл сюди"}
                </p>
                <p className="mt-1 text-sm text-[var(--bim-color-text-secondary)]">
                  або виберіть його на пристрої
                </p>
              </div>

              <button
                type="button"
                disabled={isBusy}
                onClick={() => fileInputRef.current?.click()}
                className="mt-[var(--bim-spacing-2)] min-h-[var(--bim-size-control-md)] rounded-[var(--bim-radius-md)] border border-[var(--bim-color-button-secondary-border)] bg-[var(--bim-color-button-secondary-bg)] px-[var(--bim-spacing-4)] text-sm font-medium text-[var(--bim-color-button-secondary-text)] hover:bg-[var(--bim-color-button-secondary-hover-bg)] active:bg-[var(--bim-color-button-secondary-pressed-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bim-color-border-focus)] disabled:opacity-50 disabled:pointer-events-none transition-colors"
              >
                Вибрати DXF-файл
              </button>

              <p className="mt-[var(--bim-spacing-1)] text-xs text-[var(--bim-color-text-secondary)]">
                Формат DXF · до 50 МБ
              </p>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept=".dxf,application/dxf,application/x-dxf"
            className="hidden"
            disabled={isBusy}
            onChange={(event) => {
              const selected = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (selected) {
                handleSelectFile(selected);
              }
            }}
          />
        </div>

        {/* Real progress display */}
        {isBusy && (
          <div
            className="mt-[var(--bim-spacing-4)] rounded-[var(--bim-radius-lg)] border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)] p-[var(--bim-spacing-4)]"
            role="status"
            aria-live="polite"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium text-[var(--bim-color-text-primary)]">
              <span className="inline-flex items-center gap-2">
                {step === "success" ? (
                  <CheckCircle2
                    className="size-4 text-[var(--bim-color-semantic-success)]"
                    aria-hidden="true"
                  />
                ) : (
                  <Loader2
                    className="size-4 animate-spin text-[var(--bim-color-brand-primary)]"
                    aria-hidden="true"
                  />
                )}
                {step === "creating" && "Готуємо завантаження…"}
                {step === "uploading" && (totalBytes ? `Завантаження у сховище: ${progress}%` : "Завантажуємо креслення…")}
                {step === "confirming" && "Підтверджуємо завантаження…"}
                {step === "success" && "Файл завантажено. Відкриваємо креслення…"}
              </span>
              <span className="text-[var(--bim-color-text-secondary)]">
                {step === "uploading" && totalBytes > 0
                  ? `${formatBytes(loadedBytes)} / ${formatBytes(totalBytes)}`
                  : null}
              </span>
            </div>

            <div className="mt-[var(--bim-spacing-2)] h-2 w-full overflow-hidden rounded-full bg-[var(--bim-color-border-default)]">
              <div
                role="progressbar"
                aria-label={step === "creating" ? "Підготовка завантаження" : "Завантаження DXF"}
                aria-valuenow={indefinite ? undefined : progress}
                aria-valuemin={0}
                aria-valuemax={100}
                className={`h-full transition-all duration-150 ${
                  step === "success"
                    ? "bg-[var(--bim-color-semantic-success)]"
                    : "bg-[var(--bim-color-brand-primary)]"
                } ${indefinite ? "motion-safe:animate-pulse" : ""}`}
                style={{
                  width: indefinite ? "35%" : `${progress}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Error message alert */}
        {errorMessage && (
          <div
            role="alert"
            className="mt-[var(--bim-spacing-4)] flex items-start gap-[var(--bim-spacing-3)] rounded-[var(--bim-radius-lg)] border border-[var(--bim-color-semantic-error-border)] bg-[var(--bim-color-semantic-error-bg)] p-[var(--bim-spacing-4)] text-[var(--bim-color-semantic-error)]"
          >
            <AlertCircle className="size-5 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1 text-sm break-words">
              <p className="font-semibold">{file ? "Не вдалося завантажити файл" : "Перевірте файл"}</p>
              <p className="mt-1 break-words">{errorMessage}</p>
              {!file && <button type="button" onClick={() => fileInputRef.current?.click()}
                className="mt-3 min-h-[var(--bim-size-control-md)] w-full rounded-[var(--bim-radius-md)] bg-[var(--bim-color-brand-primary)] px-4 font-medium text-[var(--bim-color-brand-on-primary)] hover:bg-[var(--bim-color-brand-primary-hover)]">
                Вибрати інший файл
              </button>}
            </div>
          </div>
        )}

        {/* Units selection */}
        <fieldset
          className="mt-[var(--bim-spacing-6)] min-w-0"
          disabled={isBusy}
        >
          <legend className="text-sm font-semibold text-[var(--bim-color-text-primary)]">
            Одиниці виміру координат креслення
          </legend>
          <p className="mt-1 text-xs text-[var(--bim-color-text-secondary)]">
            Виберіть одиниці, у яких збережено план, або визначте їх із заголовка DXF.
          </p>

          <div className="mt-[var(--bim-spacing-4)] grid gap-[var(--bim-spacing-3)] sm:grid-cols-3">
            <label
              className={`flex cursor-pointer items-start gap-[var(--bim-spacing-3)] rounded-[var(--bim-radius-md)] border p-[var(--bim-spacing-3)] transition-colors ${
                units === "mm"
                  ? "border-[var(--bim-color-brand-primary)] bg-[var(--bim-color-brand-primary-subtle)]"
                  : "border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] hover:bg-[var(--bim-color-surface-subtle)]"
              } ${isBusy ? "cursor-not-allowed opacity-60" : ""}`}
            >
              <input
                type="radio"
                name="drawing-units"
                value="mm"
                checked={units === "mm"}
                disabled={isBusy}
                onChange={() => handleUnitsChange("mm")}
                className="mt-0.5 size-4 text-[var(--bim-color-brand-primary)] focus:ring-[var(--bim-color-border-focus)]"
              />
              <div className="text-xs">
                <span className="font-medium text-[var(--bim-color-text-primary)]">
                  Міліметри (мм)
                </span>
                <p className="mt-0.5 text-[var(--bim-color-text-secondary)]">
                  Типовий стандарт архітектурних планів
                </p>
              </div>
            </label>

            <label
              className={`flex cursor-pointer items-start gap-[var(--bim-spacing-3)] rounded-[var(--bim-radius-md)] border p-[var(--bim-spacing-3)] transition-colors ${
                units === "m"
                  ? "border-[var(--bim-color-brand-primary)] bg-[var(--bim-color-brand-primary-subtle)]"
                  : "border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] hover:bg-[var(--bim-color-surface-subtle)]"
              } ${isBusy ? "cursor-not-allowed opacity-60" : ""}`}
            >
              <input
                type="radio"
                name="drawing-units"
                value="m"
                checked={units === "m"}
                disabled={isBusy}
                onChange={() => handleUnitsChange("m")}
                className="mt-0.5 size-4 text-[var(--bim-color-brand-primary)] focus:ring-[var(--bim-color-border-focus)]"
              />
              <div className="text-xs">
                <span className="font-medium text-[var(--bim-color-text-primary)]">
                  Метри (м)
                </span>
                <p className="mt-0.5 text-[var(--bim-color-text-secondary)]">
                  Для креслень у метричних одиницях
                </p>
              </div>
            </label>

            <label
              className={`flex cursor-pointer items-start gap-[var(--bim-spacing-3)] rounded-[var(--bim-radius-md)] border p-[var(--bim-spacing-3)] transition-colors ${
                units === "from_file"
                  ? "border-[var(--bim-color-brand-primary)] bg-[var(--bim-color-brand-primary-subtle)]"
                  : "border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] hover:bg-[var(--bim-color-surface-subtle)]"
              } ${isBusy ? "cursor-not-allowed opacity-60" : ""}`}
            >
              <input
                type="radio"
                name="drawing-units"
                value="from_file"
                checked={units === "from_file"}
                disabled={isBusy}
                onChange={() => handleUnitsChange("from_file")}
                className="mt-0.5 size-4 text-[var(--bim-color-brand-primary)] focus:ring-[var(--bim-color-border-focus)]"
              />
              <div className="text-xs">
                <span className="font-medium text-[var(--bim-color-text-primary)]">
                  З файлу DXF
                </span>
                <p className="mt-0.5 text-[var(--bim-color-text-secondary)]">
                  Визначити автоматично при розпізнаванні
                </p>
              </div>
            </label>
          </div>
        </fieldset>

        {/* Action submit button */}
        <div className="mt-[var(--bim-spacing-6)] flex flex-wrap items-center justify-end gap-[var(--bim-spacing-3)]">
          <button
            type="submit"
            disabled={!file || isBusy}
            className="inline-flex min-h-[var(--bim-size-control-md)] items-center justify-center rounded-[var(--bim-radius-md)] bg-[var(--bim-color-brand-primary)] px-[var(--bim-spacing-6)] text-sm font-medium text-[var(--bim-color-brand-on-primary)] hover:bg-[var(--bim-color-brand-primary-hover)] active:bg-[var(--bim-color-brand-primary-pressed)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bim-color-border-focus)] disabled:opacity-50 disabled:pointer-events-none transition-colors"
          >
            {step === "creating" && (
              <>
                <Loader2 className="mr-2 size-4 animate-spin" aria-hidden="true" />
                Підготовка…
              </>
            )}
            {step === "uploading" && (
              <>
                <Loader2 className="mr-2 size-4 animate-spin" aria-hidden="true" />
                Завантаження…
              </>
            )}
            {step === "success" && (
              <>
                <CheckCircle2 className="mr-2 size-4" aria-hidden="true" />
                Успішно
              </>
            )}
            {step === "confirming" && "Підтвердження…"}
            {step === "error" && "Спробувати знову"}
            {step === "idle" && "Завантажити креслення"}
          </button>
        </div>
      </section>
    </form>
  );
}
