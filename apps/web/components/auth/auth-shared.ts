export const AUTH_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_PASSWORD_LENGTH = 8;

export const authInputClassName =
  "mt-2 block h-10 w-full rounded-lg border border-[var(--bim-color-input-border)] bg-[var(--bim-color-input-bg)] px-3 text-sm text-[var(--bim-color-input-text)] hover:border-[var(--bim-color-input-hover-border)] focus-visible:border-[var(--bim-color-border-focus)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--bim-color-input-focus-ring)] aria-invalid:border-[var(--bim-color-input-error-border)] aria-invalid:hover:border-[var(--bim-color-input-error-border)]";

export const authPrimaryButtonClassName =
  "flex h-10 w-full items-center justify-center rounded-lg bg-[var(--bim-color-button-primary-bg)] px-4 text-sm font-medium text-[var(--bim-color-button-primary-text)] hover:bg-[var(--bim-color-button-primary-hover-bg)] active:bg-[var(--bim-color-button-primary-pressed-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bim-color-border-focus)] disabled:cursor-not-allowed disabled:bg-[var(--bim-color-button-disabled-bg)] disabled:text-[var(--bim-color-button-disabled-text)]";

export const authLinkClassName =
  "font-medium text-[var(--bim-color-border-focus)] underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--bim-color-border-focus)]";

export const authErrorAlertClassName =
  "rounded-lg border border-[var(--bim-color-semantic-error-border)] bg-[var(--bim-color-semantic-error-bg)] p-3 text-sm text-[var(--bim-color-semantic-error)]";

export const authSuccessStatusClassName =
  "mt-6 rounded-lg border border-[var(--bim-color-semantic-success-border)] bg-[var(--bim-color-semantic-success-bg)] p-4 text-sm text-[var(--bim-color-semantic-success)]";

export function validateEmail(email: string): string | undefined {
  const normalized = email.trim();
  if (!normalized) {
    return "Вкажіть адресу електронної пошти.";
  }
  if (!AUTH_EMAIL_PATTERN.test(normalized)) {
    return "Вкажіть коректну адресу електронної пошти.";
  }
  return undefined;
}

export function getAuthRedirectOrigin(): string {
  const configuredOrigin =
    process.env.NEXT_PUBLIC_SITE_URL?.trim() ||
    process.env.NEXT_PUBLIC_APP_URL?.trim();

  if (configuredOrigin) {
    return configuredOrigin.replace(/\/+$/, "");
  }

  return typeof window !== "undefined" ? window.location.origin : "";
}
