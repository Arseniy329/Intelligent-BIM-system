import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/auth/callback/route";
import { POST as clearRecoveryPost } from "@/app/auth/recovery/clear/route";
import { POST as confirmRecoveryPost } from "@/app/auth/recovery/confirm/route";
import { POST as resetPasswordPost } from "@/app/auth/reset-password/route";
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
  serverUpdateUserMock,
  serverSignOutMock,
} = vi.hoisted(() => ({
  exchangeCodeForSessionMock: vi.fn(),
  verifyOtpMock: vi.fn(),
  serverGetUserMock: vi.fn(),
  serverGetSessionMock: vi.fn(),
  serverUpdateUserMock: vi.fn(),
  serverSignOutMock: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      exchangeCodeForSession: exchangeCodeForSessionMock,
      verifyOtp: verifyOtpMock,
      getUser: serverGetUserMock,
      getSession: serverGetSessionMock,
      updateUser: serverUpdateUserMock,
      signOut: serverSignOutMock,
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
    serverSignOutMock.mockResolvedValue({ error: null });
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
    const otpRecoverySession = makeFakeSession({
      userId: "user-recovery-456",
      sessionId: "sess-otp-rec-1",
      amrMethod: "otp",
    });
    const fingerprint = computeSessionFingerprint(recoverySession)!;
    const previouslySigned = createRecoveryCookieValue(
      "user-recovery-456",
      fingerprint,
      "pkce_recovery",
    );
    expect(previouslySigned).not.toBeNull();

    for (const badSecret of [undefined, "", "   "]) {
      if (badSecret === undefined) {
        delete process.env.AUTH_RECOVERY_COOKIE_SECRET;
      } else {
        process.env.AUTH_RECOVERY_COOKIE_SECRET = badSecret;
      }

      expect(
        createRecoveryCookieValue("user-recovery-456", fingerprint, "pkce_recovery"),
      ).toBeNull();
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
        data: { user: { id: "user-recovery-456" }, session: otpRecoverySession },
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

  it("sets httpOnly recovery cookie with pkce_recovery grant on recovery PKCE callback", async () => {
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
    expect(verified?.grant).toBe("pkce_recovery");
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

  it("completes token_hash recovery flow end-to-end when Supabase verifyOtp issues an amr: 'otp' session", async () => {
    // Real Supabase verifyOtp(type: "recovery") sets amr to [{ method: "otp", timestamp }]
    const otpRecoverySession = makeFakeSession({
      userId: "user-recovery-456",
      sessionId: "sess-otp-recovery-1",
      amrMethod: "otp",
    });
    verifyOtpMock.mockResolvedValue({
      data: { user: { id: "user-recovery-456" }, session: otpRecoverySession },
      error: null,
    });

    const callbackResponse = await GET(
      new NextRequest(
        "https://app.example.com/auth/callback?token_hash=hash-recovery-1&type=recovery",
      ),
    );

    expect(verifyOtpMock).toHaveBeenCalledWith({
      token_hash: "hash-recovery-1",
      type: "recovery",
    });
    expect(callbackResponse.status).toBe(307);
    expect(callbackResponse.headers.get("location")).toBe("https://app.example.com/reset-password");

    const cookie = callbackResponse.cookies.get(RECOVERY_COOKIE_NAME);
    expect(cookie?.httpOnly).toBe(true);
    const verified = verifyRecoveryCookieValue(cookie?.value);
    expect(verified?.userId).toBe("user-recovery-456");
    expect(verified?.grant).toBe("otp_recovery");

    // Step 2: Submit new password to POST /auth/reset-password with the exact minted cookie & amr: 'otp' session
    serverGetUserMock.mockResolvedValue({
      data: { user: { id: "user-recovery-456" } },
      error: null,
    });
    serverGetSessionMock.mockResolvedValue({
      data: { session: otpRecoverySession },
      error: null,
    });
    serverUpdateUserMock.mockResolvedValue({
      data: { user: { id: "user-recovery-456" } },
      error: null,
    });

    const resetResponse = await resetPasswordPost(
      new NextRequest("https://app.example.com/auth/reset-password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${RECOVERY_COOKIE_NAME}=${cookie!.value}`,
        },
        body: JSON.stringify({
          password: "NewSecurePass123",
          confirmPassword: "NewSecurePass123",
        }),
      }),
    );

    expect(resetResponse.status).toBe(200);
    expect(serverUpdateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
    expect(serverSignOutMock).toHaveBeenCalled();
    expect(resetResponse.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);
  });

  it("rejects regular amr: 'otp' login sessions without a matching server-minted otp_recovery cookie", async () => {
    const regularOtpLoginSession = makeFakeSession({
      userId: "user-regular-123",
      sessionId: "sess-regular-otp-login",
      amrMethod: "otp",
    });
    serverGetUserMock.mockResolvedValue({
      data: { user: { id: "user-regular-123" } },
      error: null,
    });
    serverGetSessionMock.mockResolvedValue({
      data: { session: regularOtpLoginSession },
      error: null,
    });

    // Attempt 1: Regular amr: 'otp' session tries to mint a cookie via POST /auth/recovery/confirm without tokenHash
    const confirmAttempt = await confirmRecoveryPost(
      new NextRequest("https://app.example.com/auth/recovery/confirm", { method: "POST" }),
    );
    expect(confirmAttempt.status).toBe(401);
    expect(confirmAttempt.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);

    // Attempt 2: Regular amr: 'otp' session tries to submit password directly without a recovery cookie
    const noCookieSubmit = await resetPasswordPost(
      new NextRequest("https://app.example.com/auth/reset-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          password: "NewSecurePass123",
          confirmPassword: "NewSecurePass123",
        }),
      }),
    );
    expect(noCookieSubmit.status).toBe(401);
    expect(serverUpdateUserMock).not.toHaveBeenCalled();

    // Attempt 3: Regular amr: 'otp' session tries to reuse an otp_recovery cookie from another session
    const otherRecoveryCookie = createRecoveryCookieValue(
      "user-regular-123",
      "different-session-fingerprint",
      "otp_recovery",
    )!;
    const mismatchSubmit = await resetPasswordPost(
      new NextRequest("https://app.example.com/auth/reset-password", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `${RECOVERY_COOKIE_NAME}=${otherRecoveryCookie}`,
        },
        body: JSON.stringify({
          password: "NewSecurePass123",
          confirmPassword: "NewSecurePass123",
        }),
      }),
    );
    expect(mismatchSubmit.status).toBe(401);
    expect(mismatchSubmit.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);
    expect(serverUpdateUserMock).not.toHaveBeenCalled();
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
    const valid = createRecoveryCookieValue("user-recovery-456", "fp-123", "otp_recovery", now);
    expect(valid).not.toBeNull();
    expect(verifyRecoveryCookieValue(valid, now + 1000)?.userId).toBe("user-recovery-456");
    expect(verifyRecoveryCookieValue(valid, now + 1000)?.grant).toBe("otp_recovery");
    expect(verifyRecoveryCookieValue(valid, now + 601_000)).toBeNull();
    expect(verifyRecoveryCookieValue(`${valid}tampered`, now + 1000)).toBeNull();
  });
});
