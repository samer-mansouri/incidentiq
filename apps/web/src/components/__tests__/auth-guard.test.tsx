import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "@/components/AppShell";

const replaceMock = vi.fn();
const logoutMock = vi.fn();
const setSelectedProjectIdMock = vi.fn();

let mockAuthValue = {
  status: "unauthenticated" as "loading" | "authenticated" | "unauthenticated",
  user: null as { id: string; email: string } | null,
  projects: [] as Array<{ id: string; name: string }>,
  selectedProjectId: null as string | null,
  selectedProject: null as { id: string; name: string } | null,
  setSelectedProjectId: setSelectedProjectIdMock,
  login: vi.fn(),
  logout: logoutMock,
  refreshSession: vi.fn(),
};

vi.mock("next/navigation", () => ({
  usePathname: () => "/incidents",
  useRouter: () => ({ replace: replaceMock, push: vi.fn() }),
}));

vi.mock("@/lib/auth-context", () => ({
  useAuth: () => mockAuthValue,
}));

describe("AppShell auth guard", () => {
  beforeEach(() => {
    replaceMock.mockReset();
    logoutMock.mockReset();
    setSelectedProjectIdMock.mockReset();
  });

  it("redirects unauthenticated users to /login and hides protected content", async () => {
    mockAuthValue = {
      ...mockAuthValue,
      status: "unauthenticated",
      user: null,
      projects: [],
      selectedProjectId: null,
    };

    render(
      <AppShell title="Incidents">
        <div>Protected incident table</div>
      </AppShell>
    );

    expect(screen.queryByText("Protected incident table")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Authentication required");
    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith("/login?next=%2Fincidents");
    });
  });

  it("renders protected content, project selector, and supports sign out when authenticated", async () => {
    const user = userEvent.setup();
    logoutMock.mockResolvedValueOnce(undefined);

    mockAuthValue = {
      ...mockAuthValue,
      status: "authenticated",
      user: { id: "u-1", email: "ops@incidentiq.local" },
      projects: [
        { id: "proj-1", name: "Checkout Platform" },
        { id: "proj-2", name: "Payments Core" },
      ],
      selectedProjectId: "proj-1",
      selectedProject: { id: "proj-1", name: "Checkout Platform" },
    };

    render(
      <AppShell title="Incidents">
        <div>Protected incident table</div>
      </AppShell>
    );

    expect(screen.getByText("Protected incident table")).toBeInTheDocument();
    expect(screen.getByLabelText("Active project")).toHaveValue("proj-1");

    await user.selectOptions(screen.getByLabelText("Active project"), "proj-2");
    expect(setSelectedProjectIdMock).toHaveBeenCalledWith("proj-2");

    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => {
      expect(logoutMock).toHaveBeenCalledTimes(1);
      expect(replaceMock).toHaveBeenCalledWith("/login");
    });
  });
});
