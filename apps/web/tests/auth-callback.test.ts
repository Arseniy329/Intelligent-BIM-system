import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/auth/callback/route";
import { POST as clearRecoveryPost } from "@/app/auth/recovery/clear/route";
import {
  RECOVERY_COOKIE_NAME,
  createRecoveryCookieValue,
  verifyRecoveryCookieValue,
} from "@/lib/supabase/recovery-cookie";

const { exchangeCodeForSessionMock, verifyOtpMock } = vi.hoisted(() => ({
  exchangeCodeForSessionMock: vi.fn(),
  verifyOtpMock: vi.fn(),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      exchangeCodeForSession: exchangeCodeForSessionMock,
      verifyOtp: verifyOtpMock,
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

describe("GET /auth/callback & recovery cookie security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sets httpOnly recovery cookie bound to verified user.id on recovery PKCE callback", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: makeFakeJwt({
            sub: "user-recovery-456",
            amr: [{ method: "recovery", timestamp: 1700000000 }],
          }),
          user: { id: "user-recovery-456" },
        },
      },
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
  });

  it("rejects tampered ?next=/reset-password when PKCE session is a regular non-recovery login", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: {
        session: {
          access_token: makeFakeJwt({
            sub: "user-regular-123",
            amr: [{ method: "password", timestamp: 1700000000 }],
          }),
          user: { id: "user-regular-123" },
        },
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
          access_token: makeFakeJwt({ sub: "user-regular-123" }),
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
    verifyOtpMock.mockResolvedValue({
      data: { user: { id: "user-recovery-456" }, session: null },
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
        session: {
          access_token: makeFakeJwt({
            sub: "user-regular-123",
            amr: [{ method: "otp", timestamp: 1700000000 }],
          }),
          user: { id: "user-regular-123" },
        },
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

  it("redirects recovery callback failures to /reset-password?error=invalid_link and clears cookie", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: { session: null },
      error: { message: "expired" },
    });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=bad-code&next=/reset-password",
    );
    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/reset-password?error=invalid_link",
    );
    expect(response.cookies.get(RECOVERY_COOKIE_NAME)?.maxAge).toBe(0);
  });

  it("preserves /login?error=callback for non-recovery callback failures", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({
      data: { session: null },
      error: { message: "failed" },
    });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=bad-code&next=/upload",
    );
    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.com/login?error=callback");
  });

  it("clears recovery cookie via POST /auth/recovery/clear and rejects tampered/expired tokens", async () => {
    const clearResponse = await clearRecoveryPost();
    expect(clearResponse.status).toBe(200);
    const clearedCookie = clearResponse.cookies.get(RECOVERY_COOKIE_NAME);
    expect(clearedCookie?.httpOnly).toBe(true);
    expect(clearedCookie?.maxAge).toBe(0);

    const now = 1_700_000_000_000;
    const valid = createRecoveryCookieValue("user-recovery-456", now);
    expect(verifyRecoveryCookieValue(valid, now + 1000)?.userId).toBe("user-recovery-456");
    expect(verifyRecoveryCookieValue(valid, now + 601_000)).toBeNull();
    expect(verifyRecoveryCookieValue(`${valid}tampered`, now + 1000)).toBeNull();
  });
});
