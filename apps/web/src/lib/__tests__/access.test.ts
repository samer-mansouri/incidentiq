import { describe, expect, it } from "vitest";
import { assignedRole, canLead, isAdmin, roleOf } from "@/lib/access";
import type { Project } from "@/types/api";

const project = (slug: string) => ({ id: "p", name: "P", slug, role: "admin" }) as unknown as Project;

describe("roleOf", () => {
  it("keeps the assigned role in an ordinary project", () => {
    expect(isAdmin(roleOf(project("shop"), null))).toBe(true);
  });

  it("offers no changes in recorded demonstrations, even to an administrator", () => {
    const recorded = project("recorded-demonstrations");
    expect(canLead(roleOf(recorded, null))).toBe(false);
    expect(assignedRole(recorded, null)).toBe("admin");
  });
});
