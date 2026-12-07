// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LoginForm } from "@/components/auth/login-form";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";
import ForgotPasswordPage from "@/app/(auth)/forgot-password/page";
import LoginPage from "@/app/(auth)/login/page";
import ResetPasswordPage from "@/app/reset-password/page";
import {
  RECOVERY_COOKIE_NAME,
  createRecoveryCookieValue,
} from "@/lib/supabase/recovery-cookie";

const {
  routerReplaceMock,
  routerRefreshMock,
  signInWithPasswordMock,
  resetPasswordForEmailMock,
  getSessionMock,
  getUserMock,
  exchangeCodeForSessionMock,
  verifyOtpMock,
  setSessionMock,
  updateUserMock,
  signOutMock,
  onAuthStateChangeMock,
  cookieGetMock,
  serverGetUserMock,
  fetchMock,
} = vi.hoisted(() => ({
  routerReplaceMock: vi.fn(),
  routerRefreshMock: vi.fn(),
  signInWithPasswordMock: vi.fn(),
  resetPasswordForEmailMock: vi.fn(),
  getSessionMock: vi.fn(),
  getUserMock: vi.fn(),
  exchangeCodeForSessionMock: vi.fn(),
  verifyOtpMock: vi.fn(),
  setSessionMock: vi.fn(),
  updateUserMock: vi.fn(),
  signOutMock: vi.fn(),
  onAuthStateChangeMock: vi.fn(),
  cookieGetMock: vi.fn(),
  serverGetUserMock: vi.fn(),
  fetchMock: vi.fn(),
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
      getSession: getSessionMock,
      getUser: getUserMock,
      exchangeCodeForSession: exchangeCodeForSessionMock,
      verifyOtp: verifyOtpMock,
      setSession: setSessionMock,
      updateUser: updateUserMock,
      signOut: signOutMock,
      onAuthStateChange: onAuthStateChangeMock,
    },
  }),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      getUser: serverGetUserMock,
    },
  }),
}));

describe("Password Reset Flow (BIM-281)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/");
    onAuthStateChangeMock.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });
    getUserMock.mockResolvedValue({ data: { user: null }, error: null });
    serverGetUserMock.mockResolvedValue({ data: { user: null }, error: null });
    cookieGetMock.mockReturnValue(undefined);
    signOutMock.mockResolvedValue({ error: null });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ cleared: true }), { status: 200 }));
    globalThis.fetch = fetchMock as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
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

  describe("Reset password security & form flow", () => {
    it("blocks regular authenticated sessions (SIGNED_IN / getSession / getUser) without recovery proof", async () => {
      let authCallback: ((event: string, session: unknown) => void) | undefined;
      onAuthStateChangeMock.mockImplementation((cb) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      });

      const regularSession = {
        access_token: "regular-session-token",
        user: { id: "user-regular-123" },
      };
      getSessionMock.mockResolvedValue({ data: { session: regularSession }, error: null });
      getUserMock.mockResolvedValue({ data: { user: { id: "user-regular-123" } }, error: null });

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
      expect(updateUserMock).not.toHaveBeenCalled();
    });

    it("rejects non-recovery hash tokens (type=magiclink)", async () => {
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

      expect(setSessionMock).not.toHaveBeenCalled();
      expect(updateUserMock).not.toHaveBeenCalled();
    });

    it("allows confirmed PASSWORD_RECOVERY event for matching user, validates form, updates password, and clears cookie", async () => {
      let authCallback: ((event: string, session: unknown) => void) | undefined;
      onAuthStateChangeMock.mockImplementation((cb) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      });

      getUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      updateUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });

      render(<ResetPasswordForm />);

      act(() => {
        authCallback?.("PASSWORD_RECOVERY", {
          access_token: "recovery-token",
          user: { id: "user-recovery-456" },
        });
      });

      await waitFor(() => {
        expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();
      });

      const passwordInput = screen.getByLabelText("Новий пароль");
      const confirmInput = screen.getByLabelText("Підтвердіть пароль");
      const submit = screen.getByRole("button", { name: "Зберегти новий пароль" });

      fireEvent.change(passwordInput, { target: { value: "short" } });
      fireEvent.change(confirmInput, { target: { value: "other" } });
      fireEvent.click(submit);

      expect(screen.getByText("Пароль має містити щонайменше 8 символів.")).toBeInTheDocument();
      expect(screen.getByText("Паролі не збігаються.")).toBeInTheDocument();
      expect(updateUserMock).not.toHaveBeenCalled();

      const toggleButtons = screen.getAllByRole("button", { name: "Показати пароль" });
      expect(toggleButtons).toHaveLength(2);
      fireEvent.click(toggleButtons[0]);
      expect(passwordInput).toHaveAttribute("type", "text");

      vi.useFakeTimers();

      fireEvent.change(passwordInput, { target: { value: "NewSecurePass123" } });
      fireEvent.change(confirmInput, { target: { value: "NewSecurePass123" } });
      fireEvent.click(submit);

      await vi.waitFor(() => {
        expect(getUserMock).toHaveBeenCalled();
        expect(updateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
        expect(fetchMock).toHaveBeenCalledWith("/auth/recovery/clear", {
          method: "POST",
          credentials: "same-origin",
        });
        expect(signOutMock).toHaveBeenCalled();
        expect(screen.getByRole("status")).toHaveTextContent(
          "Пароль успішно оновлено. Зараз ви будете перенаправлені на сторінку входу.",
        );
      });

      vi.advanceTimersByTime(1500);
      expect(routerReplaceMock).toHaveBeenCalledWith("/login?reset=success");
      expect(routerRefreshMock).toHaveBeenCalled();
    });

    it("allows server-verified recovery user and blocks submission when active user.id mismatches", async () => {
      getUserMock.mockResolvedValueOnce({
        data: { user: { id: "user-other-789" } },
        error: null,
      });

      render(<ResetPasswordForm verifiedRecoveryUserId="user-recovery-456" />);

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await waitFor(() => {
        const alert = screen.getByText(
          "Сесія відновлення не збігається з поточним користувачем або закінчилася. Запросіть нове посилання.",
        );
        expect(alert).toHaveAttribute("role", "alert");
      });

      expect(updateUserMock).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledWith("/auth/recovery/clear", {
        method: "POST",
        credentials: "same-origin",
      });
    });

    it("ResetPasswordPage grants ready state only when signed recovery cookie matches server getUser().id", async () => {
      cookieGetMock.mockReturnValue({
        name: RECOVERY_COOKIE_NAME,
        value: createRecoveryCookieValue("user-recovery-456"),
      });
      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });

      const validPage = await ResetPasswordPage({
        searchParams: Promise.resolve({}),
      });
      render(validPage);

      expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();
      cleanup();

      // Now simulate mismatched regular user while stale recovery cookie is present
      serverGetUserMock.mockResolvedValue({
        data: { user: { id: "user-regular-123" } },
        error: null,
      });

      const mismatchedPage = await ResetPasswordPage({
        searchParams: Promise.resolve({}),
      });
      render(mismatchedPage);

      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Посилання для скидання пароля недійсне або термін його дії закінчився.",
        );
        expect(fetchMock).toHaveBeenCalledWith("/auth/recovery/clear", {
          method: "POST",
          credentials: "same-origin",
        });
      });
      expect(screen.queryByLabelText("Новий пароль")).not.toBeInTheDocument();
    });

    it("accepts hash recovery tokens (type=recovery), verifies user.id match, and updates password", async () => {
      window.history.replaceState(
        {},
        "",
        "/reset-password#access_token=acc-123&refresh_token=ref-456&type=recovery",
      );
      setSessionMock.mockResolvedValue({
        data: { session: { access_token: "acc-123", user: { id: "user-recovery-456" } } },
        error: null,
      });
      getUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      updateUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });

      render(<ResetPasswordForm />);

      await waitFor(() => {
        expect(setSessionMock).toHaveBeenCalledWith({
          access_token: "acc-123",
          refresh_token: "ref-456",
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
        expect(updateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
        expect(screen.getByRole("status")).toHaveTextContent(
          "Пароль успішно оновлено. Зараз ви будете перенаправлені на сторінку входу.",
        );
      });
    });

    it("shows invalid/expired link state on initialError and shows Ukrainian error when updateUser fails", async () => {
      render(<ResetPasswordForm initialError="invalid_link" />);

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Посилання для скидання пароля недійсне або термін його дії закінчився.",
      );
      expect(screen.getByRole("link", { name: "Запросити нове посилання" })).toHaveAttribute(
        "href",
        "/forgot-password",
      );

      cleanup();

      getUserMock.mockResolvedValue({
        data: { user: { id: "user-recovery-456" } },
        error: null,
      });
      updateUserMock.mockResolvedValue({
        data: { user: null },
        error: { code: "same_password" },
      });

      render(<ResetPasswordForm verifiedRecoveryUserId="user-recovery-456" />);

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
