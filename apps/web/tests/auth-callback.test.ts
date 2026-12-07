import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/auth/callback/route";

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

describe("GET /auth/callback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("exchanges PKCE code and redirects to /reset-password when next=/reset-password", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({ error: null });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=pkce-code&next=/reset-password",
    );
    const response = await GET(request);

    expect(exchangeCodeForSessionMock).toHaveBeenCalledWith("pkce-code");
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.com/reset-password");
  });

  it("redirects recovery callback failures to /reset-password?error=invalid_link", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({ error: { message: "expired" } });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=bad-code&next=/reset-password",
    );
    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://app.example.com/reset-password?error=invalid_link",
    );
  });

  it("verifies token_hash for recovery OTP and redirects to /reset-password", async () => {
    verifyOtpMock.mockResolvedValue({ error: null });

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
  });

  it("preserves /login?error=callback for non-recovery callback failures", async () => {
    exchangeCodeForSessionMock.mockResolvedValue({ error: { message: "failed" } });

    const request = new NextRequest(
      "https://app.example.com/auth/callback?code=bad-code&next=/upload",
    );
    const response = await GET(request);

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://app.example.com/login?error=callback");
  });
});
