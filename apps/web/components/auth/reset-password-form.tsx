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
};

export function ResetPasswordForm({ initialError = null }: ResetPasswordFormProps) {
  const router = useRouter();
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [recoveryState, setRecoveryState] = useState<RecoveryState>(
    initialError ? "invalid" : "checking",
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
      return;
    }

    let isActive = true;
    const supabase = createClient();

    const searchParams = new URLSearchParams(window.location.search);
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));

    const authSubscription = supabase.auth.onAuthStateChange?.((event, session) => {
      if (!isActive) return;
      if ((event === "PASSWORD_RECOVERY" || event === "SIGNED_IN") && session) {
        setRecoveryState((current) => (current === "success" ? current : "ready"));
      }
    });

    async function resolveRecoverySession() {
      try {
        if (searchParams.get("error") || hashParams.get("error")) {
          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
          return;
        }

        const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
        if (!isActive) return;

        if (!sessionError && sessionData?.session) {
          setRecoveryState("ready");
          return;
        }

        const code = searchParams.get("code");
        if (code) {
          const { data, error } = await supabase.auth.exchangeCodeForSession(code);
          if (!isActive) return;

          if (!error && data?.session) {
            window.history.replaceState({}, "", window.location.pathname);
            setRecoveryState("ready");
            return;
          }

          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
          return;
        }

        const tokenHash = searchParams.get("token_hash");
        const type = searchParams.get("type");
        if (tokenHash && type === "recovery") {
          const { data, error } = await supabase.auth.verifyOtp({
            token_hash: tokenHash,
            type: "recovery",
          });
          if (!isActive) return;

          if (!error && data?.session) {
            window.history.replaceState({}, "", window.location.pathname);
            setRecoveryState("ready");
            return;
          }

          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
          return;
        }

        const accessToken = hashParams.get("access_token");
        const refreshToken = hashParams.get("refresh_token");
        const hashType = hashParams.get("type");
        if (accessToken && refreshToken && (!hashType || hashType === "recovery")) {
          const { data, error } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          });
          if (!isActive) return;

          if (!error && data?.session) {
            window.history.replaceState({}, "", window.location.pathname);
            setRecoveryState("ready");
            return;
          }

          setRecoveryState((current) => (current === "ready" ? current : "invalid"));
          return;
        }

        setRecoveryState((current) => (current === "ready" ? current : "invalid"));
      } catch {
        if (!isActive) return;
        setRecoveryState((current) => (current === "ready" ? current : "invalid"));
      }
    }

    void resolveRecoverySession();

    return () => {
      isActive = false;
      authSubscription?.data?.subscription?.unsubscribe?.();
    };
  }, [initialError]);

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

    setErrors({});
    setIsLoading(true);

    try {
      const supabase = createClient();
      const { error } = await supabase.auth.updateUser({ password });

      if (error) {
        if (error.code === "same_password") {
          setErrors({ form: "Новий пароль має відрізнятися від поточного." });
        } else if (
          error.status === 401 ||
          error.status === 403 ||
          error.code === "session_not_found"
        ) {
          setErrors({
            form: "Сесія відновлення недійсна або закінчилася. Запросіть нове посилання.",
          });
        } else {
          setErrors({ form: "Не вдалося оновити пароль. Спробуйте ще раз." });
        }
        setIsLoading(false);
        return;
      }

      try {
        await supabase.auth.signOut?.();
      } catch {
        // Ignore signOut failures after password update succeeded.
      }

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
