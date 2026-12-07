"use client";

import { useState, type FormEvent } from "react";
import { createClient } from "@/lib/supabase/client";
import {
  authErrorAlertClassName,
  authInputClassName,
  authPrimaryButtonClassName,
  authSuccessStatusClassName,
  getAuthRedirectOrigin,
  validateEmail,
} from "./auth-shared";

type ForgotPasswordErrors = {
  email?: string;
  form?: string;
};

export function ForgotPasswordForm() {
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<ForgotPasswordErrors>({});
  const [isLoading, setIsLoading] = useState(false);
  const [isSent, setIsSent] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isLoading) return;

    const normalizedEmail = email.trim();
    const emailError = validateEmail(normalizedEmail);

    if (emailError) {
      setErrors({ email: emailError });
      return;
    }

    setErrors({});
    setIsLoading(true);

    try {
      const supabase = createClient();
      const redirectOrigin = getAuthRedirectOrigin();
      const { error } = await supabase.auth.resetPasswordForEmail(normalizedEmail, {
        redirectTo: `${redirectOrigin}/auth/callback?next=/reset-password`,
      });

      if (error) {
        const isRateLimited =
          error.status === 429 ||
          error.code === "over_email_send_rate_limit" ||
          error.code === "over_request_rate_limit";

        setErrors({
          form: isRateLimited
            ? "Забагато запитів. Зачекайте трохи та спробуйте ще раз."
            : "Не вдалося надіслати посилання для скидання пароля. Спробуйте ще раз пізніше.",
        });
        setIsLoading(false);
        return;
      }

      setIsSent(true);
      setIsLoading(false);
    } catch {
      setErrors({
        form: "Не вдалося надіслати посилання. Перевірте з’єднання та спробуйте ще раз.",
      });
      setIsLoading(false);
    }
  }

  if (isSent) {
    return (
      <p role="status" className={authSuccessStatusClassName}>
        Якщо акаунт із цією поштою існує, ми надіслали лист із посиланням для скидання пароля.
        Перевірте вхідні та папку «Спам».
      </p>
    );
  }

  return (
    <form noValidate onSubmit={handleSubmit} className="mt-6 space-y-5">
      <p role="alert" aria-atomic="true" className="sr-only">
        {errors.email ?? ""}
      </p>
      <div>
        <label htmlFor="forgot-password-email" className="block text-xs font-medium">
          Електронна пошта
        </label>
        <input
          id="forgot-password-email"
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
          aria-describedby={errors.email ? "forgot-password-email-error" : undefined}
          className={authInputClassName}
        />
        {errors.email && (
          <p
            id="forgot-password-email-error"
            className="mt-2 text-sm text-[var(--bim-color-semantic-error)]"
          >
            {errors.email}
          </p>
        )}
      </div>

      {errors.form && (
        <p role="alert" className={authErrorAlertClassName}>
          {errors.form}
        </p>
      )}

      <button type="submit" disabled={isLoading} className={authPrimaryButtonClassName}>
        {isLoading ? "Надсилаємо…" : "Надіслати посилання"}
      </button>
    </form>
  );
}
