// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { type ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LoginForm } from "@/components/auth/login-form";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";
import ForgotPasswordPage from "@/app/(auth)/forgot-password/page";
import LoginPage from "@/app/(auth)/login/page";

const {
  routerReplaceMock,
  routerRefreshMock,
  signInWithPasswordMock,
  resetPasswordForEmailMock,
  getSessionMock,
  exchangeCodeForSessionMock,
  verifyOtpMock,
  setSessionMock,
  updateUserMock,
  signOutMock,
  onAuthStateChangeMock,
} = vi.hoisted(() => ({
  routerReplaceMock: vi.fn(),
  routerRefreshMock: vi.fn(),
  signInWithPasswordMock: vi.fn(),
  resetPasswordForEmailMock: vi.fn(),
  getSessionMock: vi.fn(),
  exchangeCodeForSessionMock: vi.fn(),
  verifyOtpMock: vi.fn(),
  setSessionMock: vi.fn(),
  updateUserMock: vi.fn(),
  signOutMock: vi.fn(),
  onAuthStateChangeMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    replace: routerReplaceMock,
    refresh: routerRefreshMock,
    push: vi.fn(),
  }),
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
      exchangeCodeForSession: exchangeCodeForSessionMock,
      verifyOtp: verifyOtpMock,
      setSession: setSessionMock,
      updateUser: updateUserMock,
      signOut: signOutMock,
      onAuthStateChange: onAuthStateChangeMock,
    },
  }),
}));

describe("Password Reset Flow (BIM-281)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/");
    onAuthStateChangeMock.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
    getSessionMock.mockResolvedValue({ data: { session: null }, error: null });
    signOutMock.mockResolvedValue({ error: null });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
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

  describe("Reset password page & form", () => {
    it("shows invalid/expired link state when no recovery session or initialError is present", async () => {
      render(<ResetPasswordForm initialError="invalid_link" />);

      expect(screen.getByRole("alert")).toHaveTextContent(
        "Посилання для скидання пароля недійсне або термін його дії закінчився.",
      );
      expect(screen.getByRole("link", { name: "Запросити нове посилання" })).toHaveAttribute(
        "href",
        "/forgot-password",
      );
    });

    it("shows invalid link error when PKCE code exchange fails", async () => {
      window.history.replaceState({}, "", "/reset-password?code=expired-code");
      exchangeCodeForSessionMock.mockResolvedValue({
        data: { session: null },
        error: { message: "Invalid code" },
      });

      render(<ResetPasswordForm />);

      await waitFor(() => {
        expect(exchangeCodeForSessionMock).toHaveBeenCalledWith("expired-code");
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Посилання для скидання пароля недійсне або термін його дії закінчився.",
        );
      });
    });

    it("exchanges PKCE code and validates short or mismatched passwords", async () => {
      window.history.replaceState({}, "", "/reset-password?code=valid-code");
      exchangeCodeForSessionMock.mockResolvedValue({
        data: { session: { access_token: "token" } },
        error: null,
      });

      render(<ResetPasswordForm />);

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
    });

    it("accepts hash recovery tokens, updates password, and redirects to /login?reset=success", async () => {
      window.history.replaceState(
        {},
        "",
        "/reset-password#access_token=acc-123&refresh_token=ref-456&type=recovery",
      );
      setSessionMock.mockResolvedValue({
        data: { session: { access_token: "acc-123" } },
        error: null,
      });
      updateUserMock.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });

      render(<ResetPasswordForm />);

      await waitFor(() => {
        expect(setSessionMock).toHaveBeenCalledWith({
          access_token: "acc-123",
          refresh_token: "ref-456",
        });
        expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();
      });

      vi.useFakeTimers();

      fireEvent.change(screen.getByLabelText("Новий пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.change(screen.getByLabelText("Підтвердіть пароль"), {
        target: { value: "NewSecurePass123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Зберегти новий пароль" }));

      await vi.waitFor(() => {
        expect(updateUserMock).toHaveBeenCalledWith({ password: "NewSecurePass123" });
        expect(signOutMock).toHaveBeenCalled();
        expect(screen.getByRole("status")).toHaveTextContent(
          "Пароль успішно оновлено. Зараз ви будете перенаправлені на сторінку входу.",
        );
      });

      vi.advanceTimersByTime(1500);
      expect(routerReplaceMock).toHaveBeenCalledWith("/login?reset=success");
      expect(routerRefreshMock).toHaveBeenCalled();
    });

    it("shows Ukrainian error message when updateUser fails", async () => {
      getSessionMock.mockResolvedValue({
        data: { session: { access_token: "active" } },
        error: null,
      });
      updateUserMock.mockResolvedValue({
        data: { user: null },
        error: { code: "same_password" },
      });

      render(<ResetPasswordForm />);

      await waitFor(() => {
        expect(screen.getByLabelText("Новий пароль")).toBeInTheDocument();
      });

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
