import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { NextResponse } from "next/server";

export const RECOVERY_COOKIE_NAME = "bim_recovery_session";
export const RECOVERY_COOKIE_MAX_AGE_SECONDS = 600;

export type RecoveryGrant = "pkce_recovery" | "otp_recovery";

export type RecoveryCookiePayload = {
  userId: string;
  sessionFingerprint: string;
  grant: RecoveryGrant;
  exp: number;
};

function isRecoveryGrant(value: unknown): value is RecoveryGrant {
  return value === "pkce_recovery" || value === "otp_recovery";
}

function getSigningKey(): string | null {
  const secret = process.env.AUTH_RECOVERY_COOKIE_SECRET?.trim();
  if (!secret) {
    return null;
  }

  return `bim-recovery-v1:${secret}`;
}

function signPayload(encodedPayload: string, signingKey: string): Buffer {
  return createHmac("sha256", signingKey).update(encodedPayload).digest();
}

export function createRecoveryCookieValue(
  userId: string,
  sessionFingerprint: string,
  grant: RecoveryGrant,
  nowMs = Date.now(),
): string | null {
  const signingKey = getSigningKey();
  if (!signingKey || !userId || !sessionFingerprint || !isRecoveryGrant(grant)) {
    return null;
  }

  const payload: RecoveryCookiePayload = {
    userId,
    sessionFingerprint,
    grant,
    exp: nowMs + RECOVERY_COOKIE_MAX_AGE_SECONDS * 1000,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signPayload(encodedPayload, signingKey).toString("base64url");
  return `${encodedPayload}.${signature}`;
}

export function verifyRecoveryCookieValue(
  cookieValue: string | undefined | null,
  nowMs = Date.now(),
): RecoveryCookiePayload | null {
  const signingKey = getSigningKey();
  if (!signingKey || !cookieValue) {
    return null;
  }

  const parts = cookieValue.split(".");
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSignature] = parts;
  if (!encodedPayload || !providedSignature) return null;

  try {
    const expectedSig = signPayload(encodedPayload, signingKey);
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
      typeof parsed.sessionFingerprint !== "string" ||
      parsed.sessionFingerprint.length === 0 ||
      !isRecoveryGrant(parsed.grant) ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= nowMs
    ) {
      return null;
    }

    return {
      userId: parsed.userId,
      sessionFingerprint: parsed.sessionFingerprint,
      grant: parsed.grant,
      exp: parsed.exp,
    };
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

export function setRecoveryCookie(
  response: NextResponse,
  userId: string,
  sessionFingerprint: string,
  grant: RecoveryGrant,
): boolean {
  const cookieValue = createRecoveryCookieValue(userId, sessionFingerprint, grant);
  if (!cookieValue) {
    clearRecoveryCookie(response);
    return false;
  }

  response.cookies.set(
    RECOVERY_COOKIE_NAME,
    cookieValue,
    getRecoveryCookieOptions(RECOVERY_COOKIE_MAX_AGE_SECONDS),
  );
  return true;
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

function hasAmrMethod(amr: unknown, allowedMethods: readonly string[]): boolean {
  if (!Array.isArray(amr)) return false;

  return amr.some((entry) => {
    if (typeof entry === "string") {
      return allowedMethods.includes(entry);
    }
    if (entry && typeof entry === "object" && "method" in entry) {
      const method = (entry as { method?: unknown }).method;
      return typeof method === "string" && allowedMethods.includes(method);
    }
    return false;
  });
}

export function hasRecoveryAmrClaim(amr: unknown): boolean {
  return hasAmrMethod(amr, ["recovery"]);
}

export function hasOtpOrRecoveryAmrClaim(amr: unknown): boolean {
  return hasAmrMethod(amr, ["otp", "recovery"]);
}

export function computeSessionFingerprint(
  session: { access_token?: string | null; refresh_token?: string | null } | null | undefined,
): string | null {
  if (!session) return null;

  const jwtPayload = decodeJwtPayload(session.access_token);
  const sessionId =
    typeof jwtPayload?.session_id === "string" && jwtPayload.session_id.length > 0
      ? jwtPayload.session_id
      : null;

  const rawBinding = sessionId
    ? `session_id:${sessionId}`
    : typeof session.refresh_token === "string" && session.refresh_token.length > 0
      ? `refresh_token:${session.refresh_token}`
      : typeof session.access_token === "string" && session.access_token.length > 0
        ? `access_token:${session.access_token}`
        : null;

  if (!rawBinding) return null;

  return createHash("sha256").update(rawBinding).digest("base64url");
}

export function verifyActiveRecoverySession(params: {
  cookieValue: string | undefined | null;
  userId: string | undefined | null;
  session: { access_token?: string | null; refresh_token?: string | null } | null | undefined;
  nowMs?: number;
}): RecoveryCookiePayload | null {
  const parsedCookie = verifyRecoveryCookieValue(params.cookieValue, params.nowMs);
  if (!parsedCookie) return null;

  if (!params.userId || params.userId !== parsedCookie.userId) {
    return null;
  }

  const sessionFingerprint = computeSessionFingerprint(params.session);
  if (!sessionFingerprint || sessionFingerprint !== parsedCookie.sessionFingerprint) {
    return null;
  }

  const jwtPayload = decodeJwtPayload(params.session?.access_token);
  const hasExpectedAmr =
    parsedCookie.grant === "pkce_recovery"
      ? hasRecoveryAmrClaim(jwtPayload?.amr)
      : hasOtpOrRecoveryAmrClaim(jwtPayload?.amr);

  if (!hasExpectedAmr) {
    return null;
  }

  return parsedCookie;
}
