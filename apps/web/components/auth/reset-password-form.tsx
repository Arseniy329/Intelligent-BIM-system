"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  MIN_PASSWORD_LENGTH,
  authErrorAlertClassName,
  authInputClassName,
  authPrimaryButtonClassName,
  authSuccessStatusClassName,
} from "./auth-shared";
import { PasswordInput } from "./password-input";

type RecoveryState = "checking" | "ready" | "invalid" | "success";

type ResetPasswordErrors = {
  password?: string;
  confirmPassword?: string;
  form?: string;
};

type ResetPasswordFormProps = {
  initialError?: string | null;
  verifiedRecoveryUserId?: string | null;
  clearStaleRecoveryCookie?: boolean;
};

async function clearServerRecoveryCookie(): Promise<void> {
  if (typeof fetch !== "function") return;
  try {
    await fetch("/auth/recovery/clear", {
      method: "POST",
      credentials: "same-origin",
    });
  } catch {
    // Ignore network/test environment errors when clearing the recovery cookie.
  }
}

async function confirmRecoveryOnServer(payload?: {
  tokenHash?: string;
  type?: string;
}): Promise<string | null> {
  if (typeof fetch !== "function") return null;
  try {
    const response = await fetch("/auth/recovery/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as { userId?: unknown };
    return typeof data.userId === "string" && data.userId.length > 0 ? data.userId : null;
  } catch {
    return null;
  }
}

export function ResetPasswordForm({
  initialError = null,
  verifiedRecoveryUserId = null,
  clearStaleRecoveryCookie = false,
}: ResetPasswordFormProps) {
  const router = useRouter();
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasServerVerifiedRecovery = !initialError && Boolean(verifiedRecoveryUserId);

  const [confirmedRecoveryUserId, setConfirmedRecoveryUserId] = useState<string | null>(
    hasServerVerifiedRecovery ? verifiedRecoveryUserId : null,
  );
  const [recoveryState, setRecoveryState] = useState<RecoveryState>(
    initialError ? "invalid" : hasServerVerifiedRecovery ? "ready" : "checking",
  );
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [errors, setErrors] = useState<ResetPasswordErrors>({});
  const [isLoading, setIsLoading] = useState(false);

  const validationErrors = [errors.password, errors.confirmPassword].filter(Boolean).join(" ");

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current !== null) {
        clearTimeout(redirectTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (initialError) {
      void clearServerRecoveryCookie();
      return;
    }

    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));

    if (hasServerVerifiedRecovery) {
      if (searchParams.get("error") || hashParams.get("error")) {
        void clearServerRecoveryCookie();
        queueMicrotask(() => {
          setConfirmedRecoveryUserId(null);
          setRecoveryState("invalid");
        });
      }
      return;
    }

    if (clearStaleRecoveryCookie) {
      void clearServerRecoveryCookie();
    }

    let isActive = true;
    const supabase = createClient();

    const tokenHash = searchParams.get("token_hash");
    const type = searchParams.get("type");
    const accessToken = hashParams.get("access_token");
    const refreshToken = hashParams.get("refresh_token");
    const hashType = hashParams.get("type");
    const hasExplicitTokenParams =
      Boolean(tokenHash && type === "recovery") ||
      Boolean(accessToken && refreshToken && hashType === "recovery");

    const authSubscription = supabase.auth.onAuthStateChange?.((event, session) => {
      if (!isActive || hasExplicitTokenParams) return;
      if (event === "PASSWORD_RECOVERY" && session?.user?.id) {
        void (async () => {
          const confirmedUserId = await confirmRecoveryOnServer();
          if (!isActive) return;

          if (confirmedUserId && confirmedUserId === session.user.id) {
            setConfirmedRecoveryUserId(confirmedUserId);
            setRecoveryState((current) => (current === "success" ? current : "ready"));
            return;
          }

          await clearServerRecoveryCookie();
          if (!isActive) return;
          setConfirmedRecoveryUserId(null);
          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
        })();
      }
    });

    async function resolveClientRecovery() {
      try {
        if (searchParams.get("error") || hashParams.get("error")) {
          await clearServerRecoveryCookie();
          if (!isActive) return;
          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
          return;
        }

        if (tokenHash && type === "recovery") {
          const confirmedUserId = await confirmRecoveryOnServer({
            tokenHash,
            type: "recovery",
          });
          if (!isActive) return;

          if (confirmedUserId) {
            window.history.replaceState({}, "", window.location.pathname);
            setConfirmedRecoveryUserId(confirmedUserId);
            setRecoveryState("ready");
            return;
          }

          await clearServerRecoveryCookie();
          if (!isActive) return;
          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
          return;
        }

        if (accessToken && refreshToken && hashType === "recovery") {
          const { data, error } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          });
          if (!isActive) return;

          const clientUserId = data?.user?.id ?? data?.session?.user?.id;
          if (!error && clientUserId) {
            const confirmedUserId = await confirmRecoveryOnServer();
            if (!isActive) return;

            if (confirmedUserId && confirmedUserId === clientUserId) {
              window.history.replaceState({}, "", window.location.pathname);
              setConfirmedRecoveryUserId(confirmedUserId);
              setRecoveryState("ready");
              return;
            }
          }

          await clearServerRecoveryCookie();
          if (!isActive) return;
          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
          return;
        }

        // Allow Supabase client initialization to flush PASSWORD_RECOVERY events
        // without trusting getSession() as proof of password recovery.
        await supabase.auth.getSession?.();
        if (!isActive) return;

        setRecoveryState((current) => (current === "ready" ? current : "invalid"));
      } catch {
        if (!isActive) return;
        setRecoveryState((current) => (current === "ready" ? current : "invalid"));
      }
    }

    void resolveClientRecovery();

    return () => {
      isActive = false;
      authSubscription?.data?.subscription?.unsubscribe?.();
    };
  }, [clearStaleRecoveryCookie, hasServerVerifiedRecovery, initialError]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isLoading) return;

    const nextErrors: ResetPasswordErrors = {};

    if (!password) {
      nextErrors.password = "Вкажіть новий пароль.";
    } else if (password.length < MIN_PASSWORD_LENGTH) {
      nextErrors.password = `Пароль має містити щонайменше ${MIN_PASSWORD_LENGTH} символів.`;
    }

    if (!confirmPassword) {
      nextErrors.confirmPassword = "Підтвердіть пароль.";
    } else if (confirmPassword !== password) {
      nextErrors.confirmPassword = "Паролі не збігаються.";
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    if (!confirmedRecoveryUserId) {
      await clearServerRecoveryCookie();
      setRecoveryState("invalid");
      return;
    }

    setErrors({});
    setIsLoading(true);

    try {
      const response = await fetch("/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password, confirmPassword }),
      });

      let payload: { ok?: boolean; code?: string; error?: string } = {};
      try {
        payload = (await response.json()) as { ok?: boolean; code?: string; error?: string };
      } catch {
        payload = {};
      }

      if (!response.ok) {
        if (response.status === 401 || payload.code === "invalid_recovery") {
          setConfirmedRecoveryUserId(null);
          setRecoveryState("invalid");
          setIsLoading(false);
          return;
        }

        setErrors({
          form: payload.error ?? "Не вдалося оновити пароль. Спробуйте ще раз.",
        });
        setIsLoading(false);
        return;
      }

      try {
        const supabase = createClient();
        await supabase.auth.signOut?.();
      } catch {
        // Ignore browser client signOut errors; server session has already been cleared.
      }

      setConfirmedRecoveryUserId(null);
      setRecoveryState("success");
      setIsLoading(false);
      redirectTimerRef.current = setTimeout(() => {
        router.replace("/login?reset=success");
        router.refresh();
      }, 1500);
    } catch {
      setErrors({
        form: "Не вдалося оновити пароль. Перевірте з’єднання та спробуйте ще раз.",
      });
      setIsLoading(false);
    }
  }

  if (recoveryState === "checking") {
    return (
      <p
        role="status"
        className="mt-6 rounded-lg border border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-subtle)] p-4 text-sm text-[var(--bim-color-text-secondary)]"
      >
        Перевіряємо посилання для скидання пароля…
      </p>
    );
  }

  if (recoveryState === "invalid") {
    return (
      <div className="mt-6 space-y-5">
        <p role="alert" className={authErrorAlertClassName}>
          Посилання для скидання пароля недійсне або термін його дії закінчився. Запросіть нове
          посилання.
        </p>
        <Link href="/forgot-password" className={authPrimaryButtonClassName}>
          Запросити нове посилання
        </Link>
      </div>
    );
  }

  if (recoveryState === "success") {
    return (
      <p role="status" className={authSuccessStatusClassName}>
        Пароль успішно оновлено. Зараз ви будете перенаправлені на сторінку входу.
      </p>
    );
  }

  return (
    <form noValidate onSubmit={handleSubmit} className="mt-6 space-y-5">
      <p role="alert" aria-atomic="true" className="sr-only">
        {validationErrors}
      </p>
      <div>
        <label htmlFor="reset-password" className="block text-xs font-medium">
          Новий пароль
        </label>
        <PasswordInput
          id="reset-password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={MIN_PASSWORD_LENGTH}
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
            setErrors((current) => ({ ...current, password: undefined, form: undefined }));
          }}
          aria-invalid={Boolean(errors.password)}
          aria-describedby={
            errors.password ? "reset-password-hint reset-password-error" : "reset-password-hint"
          }
          className={authInputClassName}
        />
        <p
          id="reset-password-hint"
          className="mt-2 text-sm text-[var(--bim-color-text-secondary)]"
        >
          Щонайменше {MIN_PASSWORD_LENGTH} символів.
        </p>
        {errors.password && (
          <p
            id="reset-password-error"
            className="mt-2 text-sm text-[var(--bim-color-semantic-error)]"
          >
            {errors.password}
          </p>
        )}
      </div>

      <div>
        <label htmlFor="reset-confirm-password" className="block text-xs font-medium">
          Підтвердіть пароль
        </label>
        <PasswordInput
          id="reset-confirm-password"
          name="confirmPassword"
          type="password"
          autoComplete="new-password"
          required
          value={confirmPassword}
          onChange={(event) => {
            setConfirmPassword(event.target.value);
            setErrors((current) => ({ ...current, confirmPassword: undefined, form: undefined }));
          }}
          aria-invalid={Boolean(errors.confirmPassword)}
          aria-describedby={errors.confirmPassword ? "reset-confirm-password-error" : undefined}
          className={authInputClassName}
        />
        {errors.confirmPassword && (
          <p
            id="reset-confirm-password-error"
            className="mt-2 text-sm text-[var(--bim-color-semantic-error)]"
          >
            {errors.confirmPassword}
          </p>
        )}
      </div>

      {errors.form && (
        <p role="alert" className={authErrorAlertClassName}>
          {errors.form}
        </p>
      )}

      <button type="submit" disabled={isLoading} className={authPrimaryButtonClassName}>
        {isLoading ? "Зберігаємо…" : "Зберегти новий пароль"}
      </button>
    </form>
  );
}
