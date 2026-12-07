"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  authErrorAlertClassName,
  authInputClassName,
  authLinkClassName,
  authPrimaryButtonClassName,
  validateEmail,
} from "./auth-shared";
import { PasswordInput } from "./password-input";

type LoginErrors = {
  email?: string;
  password?: string;
  form?: string;
};

export function LoginForm() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<LoginErrors>({});
  const [isLoading, setIsLoading] = useState(false);
  const validationErrors = [errors.email, errors.password].filter(Boolean).join(" ");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isLoading) return;

    const normalizedEmail = email.trim();
    const nextErrors: LoginErrors = {};

    const emailError = validateEmail(normalizedEmail);
    if (emailError) {
      nextErrors.email = emailError;
    }

    if (!password) {
      nextErrors.password = "Вкажіть пароль.";
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      return;
    }

    setErrors({});
    setIsLoading(true);

    try {
      const supabase = createClient();
      const { error } = await supabase.auth.signInWithPassword({
        email: normalizedEmail,
        password,
      });

      if (error) {
        setErrors({
          form:
            error.code === "email_not_confirmed"
              ? "Підтвердьте адресу електронної пошти за посиланням у листі."
              : "Не вдалося увійти. Перевірте адресу електронної пошти та пароль.",
        });
        setIsLoading(false);
        return;
      }

      router.replace("/upload");
      router.refresh();
    } catch {
      setErrors({ form: "Не вдалося увійти. Перевірте з’єднання та спробуйте ще раз." });
      setIsLoading(false);
    }
  }

  return (
    <form noValidate onSubmit={handleSubmit} className="mt-6 space-y-5">
      <p role="alert" aria-atomic="true" className="sr-only">
        {validationErrors}
      </p>
      <div>
        <label htmlFor="login-email" className="block text-xs font-medium">
          Електронна пошта
        </label>
        <input
          id="login-email"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => {
            setEmail(event.target.value);
            setErrors((current) => ({ ...current, email: undefined, form: undefined }));
          }}
          aria-invalid={Boolean(errors.email)}
          aria-describedby={errors.email ? "login-email-error" : undefined}
          className={authInputClassName}
        />
        {errors.email && (
          <p id="login-email-error" className="mt-2 text-sm text-[var(--bim-color-semantic-error)]">
            {errors.email}
          </p>
        )}
      </div>

      <div>
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="login-password" className="block text-xs font-medium">
            Пароль
          </label>
          <Link
            href="/forgot-password"
            className={`text-xs ${authLinkClassName}`}
          >
            Забули пароль?
          </Link>
        </div>
        <PasswordInput
          id="login-password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => {
            setPassword(event.target.value);
            setErrors((current) => ({ ...current, password: undefined, form: undefined }));
          }}
          aria-invalid={Boolean(errors.password)}
          aria-describedby={errors.password ? "login-password-error" : undefined}
          className={authInputClassName}
        />
        {errors.password && (
          <p id="login-password-error" className="mt-2 text-sm text-[var(--bim-color-semantic-error)]">
            {errors.password}
          </p>
        )}
      </div>

      {errors.form && (
        <p role="alert" className={authErrorAlertClassName}>
          {errors.form}
        </p>
      )}

      <button
        type="submit"
        disabled={isLoading}
        className={authPrimaryButtonClassName}
      >
        {isLoading ? "Входимо…" : "Увійти"}
      </button>
    </form>
  );
}
