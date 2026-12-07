import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";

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
  const isRecovery = nextDestination.pathname === "/reset-password" || type === "recovery";

  if (!authError && code) {
    try {
      const supabase = await createClient();
      const { error } = await supabase.auth.exchangeCodeForSession(code);

      if (!error) {
        return callbackRedirect(nextDestination);
      }
    } catch {
      // The redirect below provides a generic error without exposing auth details.
    }
  } else if (!authError && tokenHash && type) {
    try {
      const supabase = await createClient();
      const { error } = await supabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: type as EmailOtpType,
      });

      if (!error) {
        return callbackRedirect(nextDestination);
      }
    } catch {
      // The redirect below provides a generic error without exposing auth details.
    }
  }

  return callbackRedirect(
    new URL(isRecovery ? "/reset-password?error=invalid_link" : "/login?error=callback", origin),
  );
}
