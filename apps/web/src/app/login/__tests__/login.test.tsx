import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import LoginPage from "@/app/login/page";
import { ApiClientError } from "@/lib/api-client";

const replaceMock = vi.fn();
const loginMock = vi.fn();

let mockAuthState = {
  status: "unauthenticated" as "loading" | "authenticated" | "unauthenticated",
  login: loginMock,
};

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: replaceMock }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => mockAuthState,
}));

describe("LoginPage", () => {
  beforeEach(() => {
    replaceMock.mockReset();
    loginMock.mockReset();
    mockAuthState = {
      status: "unauthenticated",
      login: loginMock,
    };
  });

  it("validates empty and malformed inputs before calling login", async () => {
    const user = userEvent.setup();
    render(<LoginPage />);

    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(screen.getByText("Email address is required.")).toBeInTheDocument();
    expect(screen.getByText("Password is required.")).toBeInTheDocument();
    expect(loginMock).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText("Email address"), "not-an-email");
    await user.type(screen.getByLabelText("Password"), "short");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(screen.getByText("Enter a valid email address.")).toBeInTheDocument();
    expect(screen.getByText("Password must be at least 8 characters.")).toBeInTheDocument();
    expect(loginMock).not.toHaveBeenCalled();
  });

  it("displays ApiClientError details when sign-in fails", async () => {
    const user = userEvent.setup();
    loginMock.mockRejectedValueOnce(
      new ApiClientError(401, {
        code: "INVALID_CREDENTIALS",
        message: "Invalid email or password.",
        correlation_id: "corr-login-1",
      })
    );

    render(<LoginPage />);

    await user.type(screen.getByLabelText("Email address"), "operator@incidentiq.local");
    await user.type(screen.getByLabelText("Password"), "wrong-password-123");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Invalid email or password.");
      expect(screen.getByRole("alert")).toHaveTextContent("corr-login-1");
    });
  });

  it("submits valid credentials, redirects, and renders demo sign-in explanation", async () => {
    const user = userEvent.setup();
    loginMock.mockResolvedValueOnce(undefined);

    render(<LoginPage />);

    expect(screen.getByText("Local & Demo Sign-In")).toBeInTheDocument();

    await user.type(screen.getByLabelText("Email address"), "operator@incidentiq.local");
    await user.type(screen.getByLabelText("Password"), "valid-password-123");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => {
      expect(loginMock).toHaveBeenCalledWith({
        email: "operator@incidentiq.local",
        password: "valid-password-123",
      });
      expect(replaceMock).toHaveBeenCalledWith("/");
    });
  });
});
