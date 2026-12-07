import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";

export const RECOVERY_COOKIE_NAME = "bim_recovery_session";
export const RECOVERY_COOKIE_MAX_AGE_SECONDS = 600;

type RecoveryCookiePayload = {
  userId: string;
  exp: number;
};

function getSigningKey(): string {
  const baseSecret =
    process.env.AUTH_RECOVERY_COOKIE_SECRET?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    "bim-local-recovery-cookie-secret";

  return `bim-recovery-v1:${baseSecret}`;
}

function signPayload(encodedPayload: string): Buffer {
  return createHmac("sha256", getSigningKey()).update(encodedPayload).digest();
}

export function createRecoveryCookieValue(
  userId: string,
  nowMs = Date.now(),
): string {
  const payload: RecoveryCookiePayload = {
    userId,
    exp: nowMs + RECOVERY_COOKIE_MAX_AGE_SECONDS * 1000,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signPayload(encodedPayload).toString("base64url");
  return `${encodedPayload}.${signature}`;
}

export function verifyRecoveryCookieValue(
  cookieValue: string | undefined | null,
  nowMs = Date.now(),
): RecoveryCookiePayload | null {
  if (!cookieValue) return null;

  const parts = cookieValue.split(".");
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSignature] = parts;
  if (!encodedPayload || !providedSignature) return null;

  try {
    const expectedSig = signPayload(encodedPayload);
    const providedSig = Buffer.from(providedSignature, "base64url");

    if (expectedSig.length !== providedSig.length) {
      return null;
    }

    if (!timingSafeEqual(expectedSig, providedSig)) {
      return null;
    }

    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Partial<RecoveryCookiePayload>;

    if (
      typeof parsed.userId !== "string" ||
      parsed.userId.length === 0 ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= nowMs
    ) {
      return null;
    }

    return { userId: parsed.userId, exp: parsed.exp };
  } catch {
    return null;
  }
}

function getRecoveryCookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge,
  };
}

export function setRecoveryCookie(response: NextResponse, userId: string): void {
  response.cookies.set(
    RECOVERY_COOKIE_NAME,
    createRecoveryCookieValue(userId),
    getRecoveryCookieOptions(RECOVERY_COOKIE_MAX_AGE_SECONDS),
  );
}

export function clearRecoveryCookie(response: NextResponse): void {
  response.cookies.set(RECOVERY_COOKIE_NAME, "", getRecoveryCookieOptions(0));
}

export function decodeJwtPayload(
  token: string | undefined | null,
): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;

  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function hasRecoveryAmrClaim(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;

  return amr.some((entry) => {
    if (typeof entry === "string") {
      return entry === "recovery";
    }
    if (entry && typeof entry === "object" && "method" in entry) {
      return (entry as { method?: unknown }).method === "recovery";
    }
    return false;
  });
}
