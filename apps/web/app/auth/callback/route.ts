import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import {
  clearRecoveryCookie,
  computeSessionFingerprint,
  decodeJwtPayload,
  hasRecoveryAmrClaim,
  setRecoveryCookie,
} from "@/lib/supabase/recovery-cookie";

function callbackRedirect(destination: URL) {
  return NextResponse.redirect(destination, {
    headers: { "Cache-Control": "private, no-store" },
  });
}

function safeNextUrl(next: string | null, origin: string, fallbackPath = "/upload") {
  const fallback = new URL(fallbackPath, origin);

  if (!next?.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
    return fallback;
  }

  try {
    const destination = new URL(next, origin);
    return destination.origin === origin ? destination : fallback;
  } catch {
    return fallback;
  }
}

export async function GET(request: NextRequest) {
  const { searchParams, origin } = request.nextUrl;
  const code = searchParams.get("code");
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type");
  const authError = searchParams.get("error");
  const fallbackPath = type === "recovery" ? "/reset-password" : "/upload";
  const nextDestination = safeNextUrl(searchParams.get("next"), origin, fallbackPath);
  const isRecoveryTarget =
    nextDestination.pathname === "/reset-password" || type === "recovery";

  function rejectCallback() {
    const response = callbackRedirect(
      new URL(isRecoveryTarget ? "/reset-password?error=invalid_link" : "/login?error=callback", origin),
    );
    clearRecoveryCookie(response);
    return response;
  }

  if (authError) {
    return rejectCallback();
  }

  if (code) {
    try {
      const supabase = await createClient();
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);

      if (!error && data?.session?.user?.id) {
        if (isRecoveryTarget) {
          const jwtPayload = decodeJwtPayload(data.session.access_token);
          const sessionFingerprint = computeSessionFingerprint(data.session);
          if (!hasRecoveryAmrClaim(jwtPayload?.amr) || !sessionFingerprint) {
            return rejectCallback();
          }

          const response = callbackRedirect(nextDestination);
          if (!setRecoveryCookie(response, data.session.user.id, sessionFingerprint, "pkce_recovery")) {
            return rejectCallback();
          }
          return response;
        }

        const response = callbackRedirect(nextDestination);
        clearRecoveryCookie(response);
        return response;
      }
    } catch {
      // The redirect below provides a generic error without exposing auth details.
    }
  } else if (tokenHash && type) {
    if (isRecoveryTarget && type !== "recovery") {
      return rejectCallback();
    }

    try {
      const supabase = await createClient();
      const { data, error } = await supabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: type as EmailOtpType,
      });

      if (!error) {
        if (type === "recovery") {
          const userId = data?.user?.id ?? data?.session?.user?.id;
          const sessionFingerprint = computeSessionFingerprint(data?.session);
          if (!userId || !sessionFingerprint) {
            return rejectCallback();
          }

          const response = callbackRedirect(nextDestination);
          if (!setRecoveryCookie(response, userId, sessionFingerprint, "otp_recovery")) {
            return rejectCallback();
          }
          return response;
        }

        const response = callbackRedirect(nextDestination);
        clearRecoveryCookie(response);
        return response;
      }
    } catch {
      // The redirect below provides a generic error without exposing auth details.
    }
  }

  return rejectCallback();
}
