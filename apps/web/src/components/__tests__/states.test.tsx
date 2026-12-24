import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { SeverityBadge } from "@/components/SeverityBadge";
import { StatusBadge } from "@/components/StatusBadge";
import { UnauthorizedState } from "@/components/UnauthorizedState";

describe("Shared UI state and badge components", () => {
  it("renders LoadingState with accessible status role", () => {
    render(<LoadingState label="Loading incidents" description="Please wait" />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Loading incidents");
    expect(status).toHaveTextContent("Please wait");
  });

  it("renders ErrorState with correlation ID and invokes onRetry", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    render(
      <ErrorState
        title="API Failure"
        message="Database unreachable"
        code="DB_UNAVAILABLE"
        correlationId="corr-555"
        onRetry={onRetry}
      />
    );

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("API Failure");
    expect(alert).toHaveTextContent("Database unreachable");
    expect(alert).toHaveTextContent("DB_UNAVAILABLE");
    expect(alert).toHaveTextContent("corr-555");

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders EmptyState with title and description", () => {
    render(
      <EmptyState
        title="No incidents recorded"
        description="No incidents have been reported for this project."
      />
    );
    expect(screen.getByText("No incidents recorded")).toBeInTheDocument();
    expect(
      screen.getByText("No incidents have been reported for this project.")
    ).toBeInTheDocument();
  });

  it("renders UnauthorizedState with sign-in link", () => {
    render(<UnauthorizedState />);
    expect(screen.getByRole("alert")).toHaveTextContent("Authentication required");
    const link = screen.getByRole("link", { name: "Sign in" });
    expect(link).toHaveAttribute("href", "/login");
  });

  it("renders StatusBadge and SeverityBadge with explicit text labels", () => {
    render(
      <div>
        <StatusBadge status="REVIEW_REQUIRED" />
        <StatusBadge status="healthy" />
        <SeverityBadge severity="critical" />
      </div>
    );

    expect(screen.getByText("Review Required")).toBeInTheDocument();
    expect(screen.getByText("Healthy")).toBeInTheDocument();
    expect(screen.getByText("Critical")).toBeInTheDocument();
  });
});
