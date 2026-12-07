import Link from "next/link";
import { authLinkClassName } from "@/components/auth/auth-shared";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";

export default function ForgotPasswordPage() {
  return (
    <div>
      <h1 className="text-2xl font-semibold">Відновлення пароля</h1>
      <p className="mt-2 text-sm text-[var(--bim-color-text-secondary)]">
        Вкажіть електронну пошту, на яку зареєстровано обліковий запис, і ми надішлемо посилання для скидання пароля.
      </p>

      <ForgotPasswordForm />

      <p className="mt-6 text-center text-sm text-[var(--bim-color-text-secondary)]">
        Згадали пароль?{" "}
        <Link href="/login" className={authLinkClassName}>
          Повернутися до входу
        </Link>
      </p>
    </div>
  );
}
