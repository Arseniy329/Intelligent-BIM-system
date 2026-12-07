// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextRequest } from "next/server";
import { LoginForm } from "@/components/auth/login-form";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";
import ForgotPasswordPage from "@/app/(auth)/forgot-password/page";
import LoginPage from "@/app/(auth)/login/page";
import ResetPasswordPage from "@/app/reset-password/page";
import { GET as authCallbackGet } from "@/app/auth/callback/route";
import { POST as clearRecoveryPost } from "@/app/auth/recovery/clear/route";
import { POST as confirmRecoveryPost } from "@/app/auth/recovery/confirm/route";
import { POST as resetPasswordPost } from "@/app/auth/reset-password/route";
import {
  RECOVERY_COOKIE_NAME,
  computeSessionFingerprint,
  createRecoveryCookieValue,
} from "@/lib/supabase/recovery-cookie";

const {
  routerReplaceMock,
  routerRefreshMock,
  signInWithPasswordMock,
  resetPasswordForEmailMock,
  clientGetSessionMock,
  clientGetUserMock,
  clientExchangeCodeForSessionMock,
  clientVerifyOtpMock,
  clientSetSessionMock,
  clientSignOutMock,
  onAuthStateChangeMock,
  serverGetUserMock,
  serverGetSessionMock,
  serverUpdateUserMock,
  serverVerifyOtpMock,
  serverSignOutMock,
  cookieGetMock,
} = vi.hoisted(() => ({
  routerReplaceMock: vi.fn(),
  routerRefreshMock: vi.fn(),
  signInWithPasswordMock: vi.fn(),
  resetPasswordForEmailMock: vi.fn(),
  clientGetSessionMock: vi.fn(),
  clientGetUserMock: vi.fn(),
  clientExchangeCodeForSessionMock: vi.fn(),
  clientVerifyOtpMock: vi.fn(),
  clientSetSessionMock: vi.fn(),
  clientSignOutMock: vi.fn(),
  onAuthStateChangeMock: vi.fn(),
  serverGetUserMock: vi.fn(),
  serverGetSessionMock: vi.fn(),
  serverUpdateUserMock: vi.fn(),
  serverVerifyOtpMock: vi.fn(),
  serverSignOutMock: vi.fn(),
  cookieGetMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: routerReplaceMock,
    refresh: routerRefreshMock,
    push: vi.fn(),
  }),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: cookieGetMock,
  }),
}));

vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) => {
    const { unoptimized, ...imgProps } = props;
    void unoptimized;
    return React.createElement("img", imgProps);
  },
}));

vi.mock("next/link", async () => {
  const ReactModule = await import("react");
  return {
    default: ReactModule.forwardRef<
      HTMLAnchorElement,
      { href: string; children?: ReactNode; className?: string }
    >(function MockLink({ href, children, className, ...props }, ref) {
      return (
        <a ref={ref} href={href} className={className} {...props}>
          {children}
        </a>
      );
    }),
  };
});

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      signInWithPassword: signInWithPasswordMock,
      resetPasswordForEmail: resetPasswordForEmailMock,
      getSession: clientGetSessionMock,
      getUser: clientGetUserMock,
      exchangeCodeForSession: clientExchangeCodeForSessionMock,
      verifyOtp: clientVerifyOtpMock,
      setSession: clientSetSessionMock,
      signOut: clientSignOutMock,
      onAuthStateChange: onAuthStateChangeMock,
    },
  }),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getUser: serverGetUserMock,
      getSession: serverGetSessionMock,
      updateUser: serverUpdateUserMock,
      verifyOtp: serverVerifyOtpMock,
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

describe("Password Reset Flow (BIM-281)", () => {
  const originalFetch = globalThis.fetch;
  const originalSecret = process.env.AUTH_RECOVERY_COOKIE_SECRET;
  let activeRecoveryCookie: string | undefined;
  let fetchSpy: ReturnType<typeof vi.fn>;

  function setActiveCookieFromResponse(res: {
    cookies: { get: (name: string) => { value: string; maxAge?: number } | undefined };
  }) {
    const cookie = res.cookies.get(RECOVERY_COOKIE_NAME);
    if (!cookie) return;
    if (cookie.maxAge === 0 || !cookie.value) {
      activeRecoveryCookie = undefined;
    } else {
      activeRecoveryCookie = cookie.value;
    }
  }

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/");
    process.env.AUTH_RECOVERY_COOKIE_SECRET = "test-only-recovery-hmac-secret";
    activeRecoveryCookie = undefined;

    cookieGetMock.mockImplementation((name: string) => {
      if (name === RECOVERY_COOKIE_NAME && activeRecoveryCookie) {
        return { name: RECOVERY_COOKIE_NAME, value: activeRecoveryCookie };
      }
      return undefined;
    });

    onAuthStateChangeMock.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
    clientGetSessionMock.mockResolvedValue({ data: { session: null }, error: null });
    clientGetUserMock.mockResolvedValue({ data: { user: null }, error: null });
    clientSignOutMock.mockResolvedValue({ error: null });

    serverGetUserMock.mockResolvedValue({ data: { user: null }, error: null });
    serverGetSessionMock.mockResolvedValue({ data: { session: null }, error: null });
    serverSignOutMock.mockResolvedValue({ error: null });

    fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlPath = typeof input === "string" ? input : input.toString();
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      const headers = new Headers(init?.headers);
      if (activeRecoveryCookie) {
        headers.set("cookie", `${RECOVERY_COOKIE_NAME}=${activeRecoveryCookie}`);
      }

      if (urlPath.endsWith("/auth/recovery/confirm")) {
        const res = await confirmRecoveryPost(
          new NextRequest("https://app.example.com/auth/recovery/confirm", {
            method: "POST",
            headers,
            body: bodyStr,
          }),
        );
        setActiveCookieFromResponse(res);
        return res;
      }

      if (urlPath.endsWith("/auth/reset-password")) {
        const res = await resetPasswordPost(
          new NextRequest("https://app.example.com/auth/reset-password", {
            method: "POST",
            headers,
            body: bodyStr,
          }),
        );
        setActiveCookieFromResponse(res);
        return res;
      }

      if (urlPath.endsWith("/auth/recovery/clear")) {
        const res = await clearRecoveryPost();
        setActiveCookieFromResponse(res);
        return res;
      }

      return new Response(JSON.stringify({ error: "Unexpected URL" }), { status: 404 });
    });

    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    if (originalSecret === undefined) {
      delete process.env.AUTH_RECOVERY_COOKIE_SECRET;
    } else {
      process.env.AUTH_RECOVERY_COOKIE_SECRET = originalSecret;
    }
    delete process.env.NEXT_PUBLIC_SITE_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
  });

  describe("Login page & form integration", () => {
    it("renders 'Забули пароль?' link navigating to /forgot-password while preserving existing login locators", () => {
      render(<LoginForm />);

      expect(screen.getByLabelText("Електронна пошта")).toBeInTheDocument();
      expect(screen.getByLabelText("Пароль")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Увійти" })).toBeInTheDocument();

      const forgotLink = screen.getByRole("link", { name: "Забули пароль?" });
      expect(forgotLink).toHaveAttribute("href", "/forgot-password");
    });

    it("renders password reset success banner on LoginPage when reset=success", async () => {
      const page = await LoginPage({
        searchParams: Promise.resolve({ reset: "success" }),
      });
      render(page);

      expect(screen.getByRole("status")).toHaveTextContent(
        "Пароль успішно оновлено. Увійдіть із новим паролем.",
      );
    });
  });

  describe("Forgot password page & form", () => {
    it("renders forgot password page copy and back-to-login link", () => {
      render(<ForgotPasswordPage />);

      expect(screen.getByRole("heading", { name: "Відновлення пароля" })).toBeInTheDocument();
      expect(screen.getByLabelText("Електронна пошта")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Надіслати посилання" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Повернутися до входу" })).toHaveAttribute(
        "href",
        "/login",
      );
    });

    it("validates empty and malformed email addresses", () => {
      render(<ForgotPasswordForm />);

      const submit = screen.getByRole("button", { name: "Надіслати посилання" });
      fireEvent.click(submit);

      expect(
        screen.getByText("Вкажіть адресу електронної пошти.", {
          selector: "#forgot-password-email-error",
        }),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("Електронна пошта")).toHaveAttribute("aria-invalid", "true");
      expect(resetPasswordForEmailMock).not.toHaveBeenCalled();

      fireEvent.change(screen.getByLabelText("Електронна пошта"), {
        target: { value: "not-an-email" },
      });
      fireEvent.click(submit);

      expect(
        screen.getByText("Вкажіть коректну адресу електронної пошти.", {
          selector: "#forgot-password-email-error",
        }),
      ).toBeInTheDocument();
      expect(resetPasswordForEmailMock).not.toHaveBeenCalled();
    });

    it("calls resetPasswordForEmail with dynamic origin redirect and shows success message", async () => {
      let resolvePromise!: (value: { error: null }) => void;
      resetPasswordForEmailMock.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePromise = resolve;
          }),
      );

      render(<ForgotPasswordForm />);

      fireEvent.change(screen.getByLabelText("Електронна пошта"), {
        target: { value: "  engineer@example.com  " },
      });
      fireEvent.click(screen.getByRole("button", { name: "Надіслати посилання" }));

      expect(screen.getByRole("button", { name: "Надсилаємо…" })).toBeDisabled();
      expect(resetPasswordForEmailMock).toHaveBeenCalledWith("engineer@example.com", {
        redirectTo: `${window.location.origin}/auth/callback?next=/reset-password`,
      });

      resolvePromise({ error: null });

      await waitFor(() => {
        expect(screen.getByRole("status")).toHaveTextContent(
          "Якщо акаунт із цією поштою існує, ми надіслали лист із посиланням для скидання пароля. Перевірте вхідні та папку «Спам».",
        );
      });
    });

    it("uses NEXT_PUBLIC_SITE_URL when configured for reset redirectTo", async () => {
      process.env.NEXT_PUBLIC_SITE_URL = "https://bim.example.com/";
      resetPasswordForEmailMock.mockResolvedValue({ error: null });

      render(<ForgotPasswordForm />);
      fireEvent.change(screen.getByLabelText("Електронна пошта"), {
        target: { value: "engineer@example.com" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Надіслати посилання" }));

      await waitFor(() => {
        expect(resetPasswordForEmailMock).toHaveBeenCalledWith("engineer@example.com", {
          redirectTo: "https://bim.example.com/auth/callback?next=/reset-password",
        });
      });
    });

    it("shows rate-limit and network error messages when resetPasswordForEmail fails", async () => {
      resetPasswordForEmailMock.mockResolvedValueOnce({
        error: { status: 429, code: "over_email_send_rate_limit" },
      });

      render(<ForgotPasswordForm />);
      fireEvent.change(screen.getByLabelText("Електронна пошта"), {
        target: { value: "engineer@example.com" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Надіслати посилання" }));

      await waitFor(() => {
        const alert = screen.getByText("Забагато запитів. Зачекайте трохи та спробуйте ще раз.");
        expect(alert).toHaveAttribute("role", "alert");
      });

      resetPasswordForEmailMock.mockRejectedValueOnce(new Error("Network error"));
      fireEvent.click(screen.getByRole("button", { name: "Надіслати посилання" }));

      await waitFor(() => {
        const alert = screen.getByText(
          "Не вдалося надіслати посилання. Перевірте з’єднання та спробуйте ще раз.",
        );
        expect(alert).toHaveAttribute("role", "alert");
      });
    });
  });

  describe("Reset password security & submit-time validation", () => {
    it("blocks regular authenticated sessions (SIGNED_IN / getSession / getUser) without recovery proof", async () => {
      let authCallback: ((event: string, session: unknown) => void) | undefined;
      onAuthStateChangeMock.mockImplementation((cb) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      });

      const regularSession = makeFakeSession({
        userId: "user-regular-123",
        sessionId: "sess-regular-1",
        amrMethod: "password",
      });
      clientGetSessionMock.mockResolvedValue({ data: { session: regularSession }, error: null });
      clientGetUserMock.mockResolvedValue({
        data: { user: { id: "user-regular-123" } },
        error: null,
      });
      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-regular-123" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValue({ data: { session: regularSession }, error: null });

      render(<ResetPasswordForm />);

      act(() => {
        authCallback?.("SIGNED_IN", regularSession);
      });

      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Посилання для скидання пароля недійсне або термін його дії закінчився.",
        );
      });

      expect(screen.queryByLabelText("Новий пароль")).not.toBeInTheDocument();
      expect(serverUpdateUserMock).not.toHaveBeenCalled();
    });

    it("blocks submission when recovery cookie expires while the page is left open", async () => {
      vi.useFakeTimers();
      const baseTime = new Date("2026-12-07T12:00:00Z").getTime();
      vi.setSystemTime(baseTime);

      const recoverySession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-rec-expire",
        amrMethod: "recovery",
      });
      const fingerprint = computeSessionFingerprint(recoverySession)!;
      activeRecoveryCookie = createRecoveryCookieValue(
        "user-recovery-456",
        fingerprint,
        "pkce_recovery",
        baseTime,
      )!;

      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValue({ data: { session: recoverySession }, error: null });

      const page = await ResetPasswordPage({ searchParams: Promise.resolve({}) });
      render(page);

      expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();

      // Leave page open past the 600s cookie TTL before submitting
      vi.setSystemTime(baseTime + 601_000);

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await vi.waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Посилання для скидання пароля недійсне або термін його дії закінчився.",
        );
      });

      expect(serverUpdateUserMock).not.toHaveBeenCalled();
      expect(activeRecoveryCookie).toBeUndefined();
    });

    it("blocks submission when active session at submit time belongs to another user or is a non-recovery session", async () => {
      const recoverySession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-rec-1",
        amrMethod: "recovery",
      });
      const fingerprint = computeSessionFingerprint(recoverySession)!;
      activeRecoveryCookie = createRecoveryCookieValue(
        "user-recovery-456",
        fingerprint,
        "pkce_recovery",
      )!;

      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValue({ data: { session: recoverySession }, error: null });

      const page = await ResetPasswordPage({ searchParams: Promise.resolve({}) });
      render(page);

      expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();

      // Case 1: Active session swapped to another user at submit time
      const otherUserSession = makeFakeSession({
        userId: "user-other-789",
        sessionId: "sess-other-789",
        amrMethod: "recovery",
      });
      serverGetUserMock.mockResolvedValueOnce({
        data: { user: { id: "user-other-789" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValueOnce({
        data: { session: otherUserSession },
        error: null,
      });

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Посилання для скидання пароля недійсне або термін його дії закінчився.",
        );
      });
      expect(serverUpdateUserMock).not.toHaveBeenCalled();
      expect(activeRecoveryCookie).toBeUndefined();

      cleanup();

      // Case 2: Re-open with valid cookie, then swap to a regular non-recovery login session for the SAME user
      activeRecoveryCookie = createRecoveryCookieValue(
        "user-recovery-456",
        fingerprint,
        "pkce_recovery",
      )!;
      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValueOnce({
        data: { session: recoverySession },
        error: null,
      });

      const page2 = await ResetPasswordPage({ searchParams: Promise.resolve({}) });
      render(page2);

      const regularLoginSession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-regular-same-user",
        amrMethod: "password",
      });
      serverGetSessionMock.mockResolvedValueOnce({
        data: { session: regularLoginSession },
        error: null,
      });

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Посилання для скидання пароля недійсне або термін його дії закінчився.",
        );
      });
      expect(serverUpdateUserMock).not.toHaveBeenCalled();
      expect(activeRecoveryCookie).toBeUndefined();
    });

    it("updates password, clears recovery cookie, signs out, and redirects when cookie & recovery session match at submit time", async () => {
      const recoverySession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-rec-valid",
        amrMethod: "recovery",
      });
      const fingerprint = computeSessionFingerprint(recoverySession)!;
      activeRecoveryCookie = createRecoveryCookieValue(
        "user-recovery-456",
        fingerprint,
        "pkce_recovery",
      )!;

      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValue({ data: { session: recoverySession }, error: null });
      serverUpdateUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });

      const page = await ResetPasswordPage({ searchParams: Promise.resolve({}) });
      render(page);

      const passwordInput = screen.getByLabelText("Новий пароль");
      const confirmInput = screen.getByLabelText("Підтвердіть пароль");
      const submit = screen.getByRole("button", { name: "Зберегти новий пароль" });

      fireEvent.change(passwordInput, { target: { value: "short" } });
      fireEvent.change(confirmInput, { target: { value: "other" } });
      fireEvent.click(submit);

      expect(screen.getByText("Пароль має містити щонайменше 8 символів.")).toBeInTheDocument();
      expect(screen.getByText("Паролі не збігаються.")).toBeInTheDocument();
      expect(serverUpdateUserMock).not.toHaveBeenCalled();

      const toggleButtons = screen.getAllByRole("button", { name: "Показати пароль" });
      expect(toggleButtons).toHaveLength(2);
      fireEvent.click(toggleButtons[0]);
      expect(passwordInput).toHaveAttribute("type", "text");

      vi.useFakeTimers();

      fireEvent.change(passwordInput, { target: { value: "NewSecurePass123" } });
      fireEvent.change(confirmInput, { target: { value: "NewSecurePass123" } });
      fireEvent.click(submit);

      await vi.waitFor(() => {
        expect(serverUpdateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
        expect(serverSignOutMock).toHaveBeenCalled();
        expect(activeRecoveryCookie).toBeUndefined();
        expect(screen.getByRole("status")).toHaveTextContent(
          "Пароль успішно оновлено. Зараз ви будете перенаправлені на сторінку входу.",
        );
      });

      vi.advanceTimersByTime(1500);
      expect(routerReplaceMock).toHaveBeenCalledWith("/login?reset=success");
      expect(routerRefreshMock).toHaveBeenCalled();
    });

    it("supports PASSWORD_RECOVERY event and hash type=recovery through server confirm + reset endpoints", async () => {
      const recoverySession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-hash-rec",
        amrMethod: "recovery",
      });

      window.history.replaceState(
        {},
        "",
        "/reset-password#access_token=acc-123&refresh_token=ref-456&type=recovery",
      );
      clientSetSessionMock.mockResolvedValue({
        data: { session: recoverySession, user: { id: "user-recovery-456" } },
        error: null,
      });
      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValue({ data: { session: recoverySession }, error: null });
      serverUpdateUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });

      render(<ResetPasswordForm />);

      await waitFor(() => {
        expect(clientSetSessionMock).toHaveBeenCalledWith({
          access_token: "acc-123",
          refresh_token: "ref-456",
        });
        expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();
      });

      expect(activeRecoveryCookie).toBeDefined();

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await waitFor(() => {
        expect(serverUpdateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
        expect(activeRecoveryCookie).toBeUndefined();
        expect(screen.getByRole("status")).toHaveTextContent(
          "Пароль успішно оновлено. Зараз ви будете перенаправлені на сторінку входу.",
        );
      });
    });

    it("completes full token_hash flow (GET /auth/callback -> ResetPasswordPage -> POST /auth/reset-password) with amr: 'otp' session", async () => {
      const otpRecoverySession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-otp-e2e-1",
        amrMethod: "otp",
      });
      serverVerifyOtpMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" }, session: otpRecoverySession },
        error: null,
      });

      // Step 1: Callback exchanges token_hash with type=recovery and receives amr: "otp" session
      const callbackRes = await authCallbackGet(
        new NextRequest(
          "https://app.example.com/auth/callback?token_hash=otp-rec-hash&type=recovery",
        ),
      );
      expect(callbackRes.status).toBe(307);
      expect(callbackRes.headers.get("location")).toBe("https://app.example.com/reset-password");
      setActiveCookieFromResponse(callbackRes);
      expect(activeRecoveryCookie).toBeDefined();

      // Step 2: ResetPasswordPage validates cookie + active amr: "otp" recovery session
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

      const page = await ResetPasswordPage({ searchParams: Promise.resolve({}) });
      render(page);

      expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();

      // Step 3: Submit new password through POST /auth/reset-password
      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await waitFor(() => {
        expect(serverUpdateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
        expect(serverSignOutMock).toHaveBeenCalled();
        expect(activeRecoveryCookie).toBeUndefined();
        expect(screen.getByRole("status")).toHaveTextContent(
          "Пароль успішно оновлено. Зараз ви будете перенаправлені на сторінку входу.",
        );
      });
    });

    it("supports direct ?token_hash=...&type=recovery via POST /auth/recovery/confirm with amr: 'otp' session", async () => {
      const otpRecoverySession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-direct-otp-1",
        amrMethod: "otp",
      });
      window.history.replaceState({}, "", "/reset-password?token_hash=direct-hash&type=recovery");
      serverVerifyOtpMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" }, session: otpRecoverySession },
        error: null,
      });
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

      render(<ResetPasswordForm />);

      await waitFor(() => {
        expect(serverVerifyOtpMock).toHaveBeenCalledWith({
          token_hash: "direct-hash",
          type: "recovery",
        });
        expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();
      });

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await waitFor(() => {
        expect(serverUpdateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
        expect(activeRecoveryCookie).toBeUndefined();
      });
    });

    it("rejects non-recovery hash tokens (type=magiclink) and shows Ukrainian error on same_password", async () => {
      window.history.replaceState(
        {},
        "",
        "/reset-password#access_token=acc-123&refresh_token=ref-456&type=magiclink",
      );

      render(<ResetPasswordForm />);

      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Посилання для скидання пароля недійсне або термін його дії закінчився.",
        );
      });
      expect(clientSetSessionMock).not.toHaveBeenCalled();

      cleanup();
      window.history.replaceState({}, "", "/reset-password");

      const recoverySession = makeFakeSession({
        userId: "user-recovery-456",
        sessionId: "sess-rec-err",
        amrMethod: "recovery",
      });
      const fingerprint = computeSessionFingerprint(recoverySession)!;
      activeRecoveryCookie = createRecoveryCookieValue(
        "user-recovery-456",
        fingerprint,
        "pkce_recovery",
      )!;

      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      serverGetSessionMock.mockResolvedValue({ data: { session: recoverySession }, error: null });
      serverUpdateUserMock.mockResolvedValue({
        data: { user: null },
        error: { code: "same_password" },
      });

      const page = await ResetPasswordPage({ searchParams: Promise.resolve({}) });
      render(page);

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "SamePassword123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "SamePassword123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await waitFor(() => {
        const alert = screen.getByText("Новий пароль має відрізнятися від поточного.");
        expect(alert).toHaveAttribute("role", "alert");
      });
    });
  });
});
