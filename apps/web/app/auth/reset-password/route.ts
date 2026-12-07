import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { MIN_PASSWORD_LENGTH } from "@/components/auth/auth-shared";
import {
  RECOVERY_COOKIE_NAME,
  clearRecoveryCookie,
  verifyActiveRecoverySession,
} from "@/lib/supabase/recovery-cookie";
import { createClient } from "@/lib/supabase/server";

type ResetPasswordBody = {
  password?: unknown;
  confirmPassword?: unknown;
};

function invalidRecoveryResponse(message?: string) {
  const response = NextResponse.json(
    {
      code: "invalid_recovery",
      error:
        message ??
        "Посилання для скидання пароля недійсне або термін його дії закінчився. Запросіть нове посилання.",
    },
    { status: 401, headers: { "Cache-Control": "private, no-store" } },
  );
  clearRecoveryCookie(response);
  return response;
}

export async function POST(request: NextRequest) {
  let body: ResetPasswordBody;
  try {
    body = (await request.json()) as ResetPasswordBody;
  } catch {
    return NextResponse.json(
      { error: "Некоректний запит." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  const password = typeof body.password === "string" ? body.password : "";
  const confirmPassword = typeof body.confirmPassword === "string" ? body.confirmPassword : "";

  if (!password) {
    return NextResponse.json(
      { error: "Вкажіть новий пароль." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  if (password.length < MIN_PASSWORD_LENGTH) {
    return NextResponse.json(
      { error: `Пароль має містити щонайменше ${MIN_PASSWORD_LENGTH} символів.` },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  if (password !== confirmPassword) {
    return NextResponse.json(
      { error: "Паролі не збігаються." },
      { status: 400, headers: { "Cache-Control": "private, no-store" } },
    );
  }

  let cookieValue = request.cookies.get(RECOVERY_COOKIE_NAME)?.value;
  if (!cookieValue) {
    try {
      const cookieStore = await cookies();
      cookieValue = cookieStore.get(RECOVERY_COOKIE_NAME)?.value;
    } catch {
      cookieValue = undefined;
    }
  }

  try {
    const supabase = await createClient();
    const [{ data: userData, error: userError }, { data: sessionData, error: sessionError }] =
      await Promise.all([supabase.auth.getUser(), supabase.auth.getSession()]);

    if (userError || sessionError) {
      return invalidRecoveryResponse(
        "Сесія відновлення недійсна або закінчилася. Запросіть нове посилання.",
      );
    }

    const verifiedCookie = verifyActiveRecoverySession({
      cookieValue,
      userId: userData?.user?.id,
      session: sessionData?.session,
    });

    if (!verifiedCookie) {
      return invalidRecoveryResponse();
    }

    const { error: updateError } = await supabase.auth.updateUser({ password });

    if (updateError) {
      if (updateError.code === "same_password") {
        return NextResponse.json(
          {
            code: "same_password",
            error: "Новий пароль має відрізнятися від поточного.",
          },
          { status: 400, headers: { "Cache-Control": "private, no-store" } },
        );
      }

      if (
        updateError.status === 401 ||
        updateError.status === 403 ||
        updateError.code === "session_not_found"
      ) {
        return invalidRecoveryResponse(
          "Сесія відновлення недійсна або закінчилася. Запросіть нове посилання.",
        );
      }

      return NextResponse.json(
        { error: "Не вдалося оновити пароль. Спробуйте ще раз." },
        { status: 400, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    try {
      await supabase.auth.signOut?.();
    } catch {
      // Ignore signOut failures after password update succeeded.
    }

    const response = NextResponse.json(
      { ok: true },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    clearRecoveryCookie(response);
    return response;
  } catch {
    return NextResponse.json(
      { error: "Не вдалося оновити пароль. Спробуйте ще раз." },
      { status: 500, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}
