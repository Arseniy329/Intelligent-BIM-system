import Link from "next/link";
import { AuthFrame } from "@/components/auth/auth-frame";
import { authLinkClassName } from "@/components/auth/auth-shared";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[] }>;
}) {
  const { error } = await searchParams;
  const initialError = typeof error === "string" ? error : Array.isArray(error) ? (error[0] ?? null) : null;

  return (
    <AuthFrame>
      <div>
        <h1 className="text-2xl font-semibold">Встановіть новий пароль</h1>
        <p className="mt-2 text-sm text-[var(--bim-color-text-secondary)]">
          Придумайте надійний пароль для вашого облікового запису.
        </p>

        <ResetPasswordForm initialError={initialError} />

        <p className="mt-6 text-center text-sm text-[var(--bim-color-text-secondary)]">
          Згадали пароль?{" "}
          <Link href="/login" className={authLinkClassName}>
            Повернутися до входу
          </Link>
        </p>
      </div>
    </AuthFrame>
  );
}
