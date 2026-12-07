import { cookies } from "next/headers";
import Link from "next/link";
import { AuthFrame } from "@/components/auth/auth-frame";
import { authLinkClassName } from "@/components/auth/auth-shared";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";
import {
  RECOVERY_COOKIE_NAME,
  verifyActiveRecoverySession,
  verifyRecoveryCookieValue,
} from "@/lib/supabase/recovery-cookie";
import { createClient } from "@/lib/supabase/server";

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[] }>;
}) {
  const { error } = await searchParams;
  const initialError =
    typeof error === "string" ? error : Array.isArray(error) ? (error[0] ?? null) : null;

  const cookieStore = await cookies();
  const rawRecoveryCookie = cookieStore.get(RECOVERY_COOKIE_NAME)?.value;
  const parsedRecoveryCookie = verifyRecoveryCookieValue(rawRecoveryCookie);

  let verifiedRecoveryUserId: string | null = null;
  if (!initialError && parsedRecoveryCookie) {
    try {
      const supabase = await createClient();
      const [{ data: userData, error: userError }, { data: sessionData, error: sessionError }] =
        await Promise.all([supabase.auth.getUser(), supabase.auth.getSession()]);

      if (!userError && !sessionError) {
        const verified = verifyActiveRecoverySession({
          cookieValue: rawRecoveryCookie,
          userId: userData?.user?.id,
          session: sessionData?.session,
        });
        verifiedRecoveryUserId = verified?.userId ?? null;
      }
    } catch {
      verifiedRecoveryUserId = null;
    }
  }

  const clearStaleRecoveryCookie = Boolean(rawRecoveryCookie) && !verifiedRecoveryUserId;

  return (
    <AuthFrame>
      <div>
        <h1 className="text-2xl font-semibold">Встановіть новий пароль</h1>
        <p className="mt-2 text-sm text-[var(--bim-color-text-secondary)]">
          Придумайте надійний пароль для вашого облікового запису.
        </p>

        <ResetPasswordForm
          initialError={initialError}
          verifiedRecoveryUserId={verifiedRecoveryUserId}
          clearStaleRecoveryCookie={clearStaleRecoveryCookie}
        />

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
