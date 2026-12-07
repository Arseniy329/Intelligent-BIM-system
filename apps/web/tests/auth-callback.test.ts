import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/auth/callback/route";
import { POST as clearRecoveryPost } from "@/app/auth/recovery/clear/route";
import { POST as confirmRecoveryPost } from "@/app/auth/recovery/confirm/route";
import {
  RECOVERY_COOKIE_NAME,
  computeSessionFingerprint,
  createRecoveryCookieValue,
  verifyRecoveryCookieValue,
} from "@/lib/supabase/recovery-cookie";

const {
  exchangeCodeForSessionMock,
  verifyOtpMock,
  serverGetUserMock,
  serverGetSessionMock,
} = vi.hoisted(() => ({
  exchangeCodeForSessionMock: vi.fn(),
  verifyOtpMock: vi.fn(),
  serverGetUserMock: vi.fn(),
  serverGetSessionMock: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      exchangeCodeForSession: exchangeCodeForSessionMock,
      verifyOtp: verifyOtpMock,
      getUser: serverGetUserMock,
      getSession: serverGetSessionMock,
    },
  }),
}));

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.fake-signature`;
}

function makeFakeSession(params: {
  userId: string;
  sessionId: string;
  amrMethod: string;
  refreshToken?: string;
}) {
  return {
    access_token: makeFakeJwt({
      sub: params.userId,
      session_id: params.sessionId,
      amr: [{ method: params.amrMethod, timestamp: 1700000000 }],
    }),
    refresh_token: params.refreshToken ?? `ref-${params.sessionId}`,
    user: { id: params.userId },
  };
}

describe("GET /auth/callback & strict recovery secret security", () => {
  const originalSecret = process.env.AUTH_RECOVERY_COOKIE_SECRET;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AUTH_RECOVERY_COOKIE_SECRET = "test-only-recovery-hmac-secret";
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.AUTH_RECOVERY_COOKIE_SECRET;
    } else {
      process.env.AUTH_RECOVERY_COOKIE_SECRET = originalSecret;
    }
  });

  it("fails closed when AUTH_RECOVERY_COOKIE_SECRET is unset or empty while normal login still succeeds", async () => {
    const recoverySession = makeFakeSession({
      userId: "user-recovery-456",
      sessionId: "sess-rec-1",
      amrMethod: "recovery",
    });
    const fingerprint = computeSessionFingerprint(recoverySession)!;
    const previouslySigned = createRecoveryCookieValue("user-recovery-456", fingerprint);
    expect(previouslySigned).not.toBeNull();

    for (const badSecret of [undefined, "", "   "]) {
      if (badSecret === undefined) {
        delete process.env.AUTH_RECOVERY_COOKIE_SECRET;
      } else {
        process.env.AUTH_RECOVERY_COOKIE_SECRET = badSecret;
      }

      expect(createRecoveryCookieValue("user-recovery-456", fingerprint)).toBeNull();
      expect(verifyRecoveryCookieValue(previouslySigned)).toBeNull();

      // Recovery PKCE callback must fail closed and NOT set recovery cookie
      exchangeCodeForSessionMock.mockResolvedValueOnce({
        data: { session: recoverySession },
        error: null,
      });
      const recoveryRes = await GET(
        new NextRequest(
          "https://app.example.com/auth/callback?code=pkce-recovery&next=/reset-password",
        ),
      );
      expect(recoveryRes.status).toBe(307);
      expect(recoveryRes.headers.get("location")).toBe(
        "https://app.example.com/reset-password?error=invalid_link",
      );
      expect(recoveryRes.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);
      expect(recoveryRes.cookies.get(RECOVERY_COOKIE_NAME)?.value).toBe("");

      // Recovery OTP callback must also fail closed
      verifyOtpMock.mockResolvedValueOnce({
        data: { user: { id: "user-recovery-456" }, session: recoverySession },
        error: null,
      });
      const otpRecoveryRes = await GET(
        new NextRequest(
          "https://app.example.com/auth/callback?token_hash=hash-123&type=recovery",
        ),
      );
      expect(otpRecoveryRes.status).toBe(307);
      expect(otpRecoveryRes.headers.get("location")).toBe(
        "https://app.example.com/reset-password?error=invalid_link",
      );
      expect(otpRecoveryRes.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);

      // Normal login callback MUST continue working normally without AUTH_RECOVERY_COOKIE_SECRET
      const loginSession = makeFakeSession({
        userId: "user-regular-123",
        sessionId: "sess-login-1",
        amrMethod: "otp",
      });
      exchangeCodeForSessionMock.mockResolvedValueOnce({
        data: { session: loginSession },
        error: null,
      });
      const loginRes = await GET(
        new NextRequest("https://app.example.com/auth/callback?code=pkce-login&next=/upload"),
      );
      expect(loginRes.status).toBe(307);
      expect(loginRes.headers.get("location")).toBe("https://app.example.com/upload");
      expect(loginRes.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);
    }
  });

  it("sets httpOnly recovery cookie bound to verified user.id and session fingerprint on recovery PKCE callback", async () => {
    const recoverySession = makeFakeSession({
      userId: "user-recovery-456",
      sessionId: "sess-rec-1",
      amrMethod: "recovery",
    });
    exchangeCodeForSessionMock.mockResolvedValue({
      data: { session: recoverySession },
      error: null,
    });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=pkce-recovery&next=/reset-password",
    );
    const response = await GET(request);

    expect(exchangeCodeForSessionMock).toHaveBeenCalledWith("pkce-recovery");
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.com/reset-password");

    const cookie = response.cookies.get(RECOVERY_COOKIE_NAME);
    expect(cookie).toBeDefined();
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("lax");
    expect(cookie?.path).toBe("/");
    expect(cookie?.maxAge).toBe(600);

    const verified = verifyRecoveryCookieValue(cookie?.value);
    expect(verified?.userId).toBe("user-recovery-456");
    expect(verified?.sessionFingerprint).toBe(computeSessionFingerprint(recoverySession));
  });

  it("rejects tampered ?next=/reset-password when PKCE session is a regular non-recovery login", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: {
        session: makeFakeSession({
          userId: "user-regular-123",
          sessionId: "sess-login-1",
          amrMethod: "password",
        }),
      },
      error: null,
    });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=pkce-login&next=/reset-password",
    );
    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/reset-password?error=invalid_link",
    );

    const cookie = response.cookies.get(RECOVERY_COOKIE_NAME);
    expect(cookie?.maxAge).toBe(0);
    expect(verifyRecoveryCookieValue(cookie?.value)).toBeNull();
  });

  it("rejects ?next=/reset-password when JWT lacks amr recovery proof", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: makeFakeJwt({ sub: "user-regular-123", session_id: "sess-no-amr" }),
          refresh_token: "ref-no-amr",
          user: { id: "user-regular-123" },
        },
      },
      error: null,
    });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=pkce-no-amr&next=/reset-password",
    );
    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/reset-password?error=invalid_link",
    );
    expect(verifyRecoveryCookieValue(response.cookies.get(RECOVERY_COOKIE_NAME)?.value)).toBeNull();
  });

  it("verifies token_hash for type=recovery, sets recovery cookie, and redirects to /reset-password", async () => {
    const recoverySession = makeFakeSession({
      userId: "user-recovery-456",
      sessionId: "sess-otp-1",
      amrMethod: "recovery",
    });
    verifyOtpMock.mockResolvedValue({
      data: { user: { id: "user-recovery-456" }, session: recoverySession },
      error: null,
    });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?token_hash=hash-123&type=recovery",
    );
    const response = await GET(request);

    expect(verifyOtpMock).toHaveBeenCalledWith({
      token_hash: "hash-123",
      type: "recovery",
    });
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.com/reset-password");

    const cookie = response.cookies.get(RECOVERY_COOKIE_NAME);
    expect(cookie?.httpOnly).toBe(true);
    expect(verifyRecoveryCookieValue(cookie?.value)?.userId).toBe("user-recovery-456");
  });

  it("rejects non-recovery OTP types targeting /reset-password", async () => {
    const request = new NextRequest(
      "https://app.example.com/auth/callback?token_hash=hash-123&type=magiclink&next=/reset-password",
    );
    const response = await GET(request);

    expect(verifyOtpMock).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/reset-password?error=invalid_link",
    );
    expect(verifyRecoveryCookieValue(response.cookies.get(RECOVERY_COOKIE_NAME)?.value)).toBeNull();
  });

  it("redirects normal login callback to /upload without setting a recovery cookie", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: {
        session: makeFakeSession({
          userId: "user-regular-123",
          sessionId: "sess-signup-1",
          amrMethod: "otp",
        }),
      },
      error: null,
    });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=pkce-signup&next=/upload",
    );
    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.com/upload");
    const cookie = response.cookies.get(RECOVERY_COOKIE_NAME);
    expect(cookie?.maxAge).toBe(0);
    expect(verifyRecoveryCookieValue(cookie?.value)).toBeNull();
  });

  it("redirects recovery callback failures to /reset-password?error=invalid_link and preserves /login?error=callback", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: { session: null },
      error: { message: "expired" },
    });

    const recoveryRes = await GET(
      new NextRequest("https://app.example.com/auth/callback?code=bad-code&next=/reset-password"),
    );
    expect(recoveryRes.status).toBe(307);
    expect(recoveryRes.headers.get("location")).toBe(
      "https://app.example.com/reset-password?error=invalid_link",
    );
    expect(recoveryRes.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);

    const loginRes = await GET(
      new NextRequest("https://app.example.com/auth/callback?code=bad-code&next=/upload"),
    );
    expect(loginRes.status).toBe(307);
    expect(loginRes.headers.get("location")).toBe("https://app.example.com/login?error=callback");
  });

  it("POST /auth/recovery/confirm rejects non-recovery sessions and missing secret, and succeeds for recovery sessions", async () => {
    serverGetUserMock.mockResolvedValue({
      data: { user: { id: "user-regular-123" } },
      error: null,
    });
    serverGetSessionMock.mockResolvedValue({
      data: {
        session: makeFakeSession({
          userId: "user-regular-123",
          sessionId: "sess-login-1",
          amrMethod: "password",
        }),
      },
      error: null,
    });

    const regularRes = await confirmRecoveryPost(
      new NextRequest("https://app.example.com/auth/recovery/confirm", { method: "POST" }),
    );
    expect(regularRes.status).toBe(401);
    expect(regularRes.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);

    const recoverySession = makeFakeSession({
      userId: "user-recovery-456",
      sessionId: "sess-rec-confirm",
      amrMethod: "recovery",
    });
    serverGetUserMock.mockResolvedValue({
      data: { user: { id: "user-recovery-456" } },
      error: null,
    });
    serverGetSessionMock.mockResolvedValue({
      data: { session: recoverySession },
      error: null,
    });

    delete process.env.AUTH_RECOVERY_COOKIE_SECRET;
    const noSecretRes = await confirmRecoveryPost(
      new NextRequest("https://app.example.com/auth/recovery/confirm", { method: "POST" }),
    );
    expect(noSecretRes.status).toBe(401);

    process.env.AUTH_RECOVERY_COOKIE_SECRET = "test-only-recovery-hmac-secret";
    const okRes = await confirmRecoveryPost(
      new NextRequest("https://app.example.com/auth/recovery/confirm", { method: "POST" }),
    );
    expect(okRes.status).toBe(200);
    expect(verifyRecoveryCookieValue(okRes.cookies.get(RECOVERY_COOKIE_NAME)?.value)?.userId).toBe(
      "user-recovery-456",
    );
  });

  it("clears recovery cookie via POST /auth/recovery/clear and rejects tampered/expired tokens", async () => {
    const clearResponse = await clearRecoveryPost();
    expect(clearResponse.status).toBe(200);
    const clearedCookie = clearResponse.cookies.get(RECOVERY_COOKIE_NAME);
    expect(clearedCookie?.httpOnly).toBe(true);
    expect(clearedCookie?.maxAge).toBe(0);

    const now = 1_700_000_000_000;
    const valid = createRecoveryCookieValue("user-recovery-456", "fp-123", now);
    expect(valid).not.toBeNull();
    expect(verifyRecoveryCookieValue(valid, now + 1000)?.userId).toBe("user-recovery-456");
    expect(verifyRecoveryCookieValue(valid, now + 601_000)).toBeNull();
    expect(verifyRecoveryCookieValue(`${valid}tampered`, now + 1000)).toBeNull();
  });
});
