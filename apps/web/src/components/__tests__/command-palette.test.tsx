import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPalette } from "@/components/CommandPalette";
import { apiClient } from "@/lib/api-client";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ projects: [], selectedProjectId: "proj-1", setSelectedProjectId: vi.fn() }),
}));

describe("CommandPalette", () => {
  beforeEach(() => {
    push.mockReset();
    vi.spyOn(apiClient, "listProjectIncidents").mockResolvedValue({ items: [], next_cursor: null, has_more: false });
  });

  it("opens the page whose name matches, ahead of matches in descriptions", async () => {
    const onClose = vi.fn();
    render(<CommandPalette onClose={onClose} />);
    await userEvent.setup().keyboard("eval{Enter}");
    expect(push).toHaveBeenCalledWith("/evaluations");
    expect(onClose).toHaveBeenCalled();
  });

  it("opens a pasted trace ID and closes on Escape", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<CommandPalette onClose={onClose} />);
    await user.keyboard("a".repeat(32));
    expect(await screen.findByRole("option", { name: /Open trace/ })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
