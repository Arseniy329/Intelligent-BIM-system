import { NextResponse, type NextRequest } from "next/server";
import {
  clearRecoveryCookie,
  computeSessionFingerprint,
  decodeJwtPayload,
  hasRecoveryAmrClaim,
  setRecoveryCookie,
} from "@/lib/supabase/recovery-cookie";
import { createClient } from "@/lib/supabase/server";

type ConfirmPayload = {
  tokenHash?: unknown;
  type?: unknown;
};

function unauthorizedRecovery() {
  const response = NextResponse.json(
    {
      code: "invalid_recovery",
      error: "Посилання для скидання пароля недійсне або термін його дії закінчився.",
    },
    { status: 401, headers: { "Cache-Control": "private, no-store" } },
  );
  clearRecoveryCookie(response);
  return response;
}

export async function POST(request: NextRequest) {
  let body: ConfirmPayload = {};
  try {
    const raw = await request.text();
    if (raw) {
      body = JSON.parse(raw) as ConfirmPayload;
    }
  } catch {
    return unauthorizedRecovery();
  }

  try {
    const supabase = await createClient();

    if (typeof body.tokenHash === "string" && body.tokenHash.length > 0) {
      if (body.type !== "recovery") {
        return unauthorizedRecovery();
      }

      const { data, error } = await supabase.auth.verifyOtp({
        token_hash: body.tokenHash,
        type: "recovery",
      });

      const userId = data?.user?.id ?? data?.session?.user?.id;
      const sessionFingerprint = computeSessionFingerprint(data?.session);
      if (error || !userId || !sessionFingerprint) {
        return unauthorizedRecovery();
      }

      const response = NextResponse.json(
        { userId },
        { headers: { "Cache-Control": "private, no-store" } },
      );
      if (!setRecoveryCookie(response, userId, sessionFingerprint, "otp_recovery")) {
        return unauthorizedRecovery();
      }
      return response;
    }

    const [{ data: userData, error: userError }, { data: sessionData, error: sessionError }] =
      await Promise.all([supabase.auth.getUser(), supabase.auth.getSession()]);

    const userId = userData?.user?.id;
    const session = sessionData?.session;
    const jwtPayload = decodeJwtPayload(session?.access_token);
    const sessionFingerprint = computeSessionFingerprint(session);

    if (
      userError ||
      sessionError ||
      !userId ||
      !session ||
      !sessionFingerprint ||
      !hasRecoveryAmrClaim(jwtPayload?.amr)
    ) {
      return unauthorizedRecovery();
    }

    const response = NextResponse.json(
      { userId },
      { headers: { "Cache-Control": "private, no-store" } },
    );
    if (!setRecoveryCookie(response, userId, sessionFingerprint, "pkce_recovery")) {
      return unauthorizedRecovery();
    }
    return response;
  } catch {
    return unauthorizedRecovery();
  }
}
