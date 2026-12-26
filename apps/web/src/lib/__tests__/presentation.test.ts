import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { linePaths, niceMax } from "@/components/charts/scale";
import { groupTimeline } from "@/components/incident/Chronology";
import { stripCitations } from "@/components/incident/citations";
import { safeNextPath } from "@/lib/access";
import { formatDuration, formatPercent, formatUsd } from "@/lib/format";
import { THEME_KEY, useTheme } from "@/lib/theme";

describe("theme preference", () => {
  beforeEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
  });

  it("applies and remembers an explicit choice", () => {
    const first = renderHook(() => useTheme());
    expect(first.result.current[0]).toBe("system");
    act(() => first.result.current[1]("dark"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem(THEME_KEY)).toBe("dark");
    expect(renderHook(() => useTheme()).result.current[0]).toBe("dark");
  });

  it("falls back to the system theme for an unknown stored value", () => {
    window.localStorage.setItem(THEME_KEY, "neon");
    expect(renderHook(() => useTheme()).result.current[0]).toBe("system");
  });
});

describe("safeNextPath", () => {
  it("keeps same-site paths and rejects addresses that leave the application", () => {
    expect(safeNextPath("/incidents?state=active")).toBe("/incidents?state=active");
    for (const unsafe of [null, "", "//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)"]) {
      expect(safeNextPath(unsafe)).toBe("/");
    }
  });
});

describe("charts", () => {
  it("rounds axis maxima up", () => {
    expect([0, 3, 12, 230, 1000].map(niceMax)).toEqual([1, 5, 20, 250, 1000]);
  });

  it("breaks a line where data is missing instead of drawing zero", () => {
    expect(linePaths([{ x: 0, y: 1 }, { x: 1, y: 2 }, { x: 2, y: null }, { x: 3, y: 4 }])).toEqual(["M0.0 1.0L1.0 2.0", "M3.0 4.0"]);
  });
});

describe("incident presentation", () => {
  it("removes inline citations but keeps the sentence", () => {
    expect(stripCitations("Payment returned 503 [E1, E12] for all calls [E3].")).toBe("Payment returned 503 for all calls.");
  });

  it("collapses only consecutive events of the same type", () => {
    const entry = (timestamp: string, event_type: string) => ({ timestamp, event_type, summary: event_type }) as Parameters<typeof groupTimeline>[0][number];
    const groups = groupTimeline([entry("2026-01-01T00:03:00Z", "alert"), entry("2026-01-01T00:01:00Z", "alert"), entry("2026-01-01T00:04:00Z", "review"), entry("2026-01-01T00:05:00Z", "alert")]);
    expect(groups.map((g) => g.length)).toEqual([2, 1, 1]);
  });

  it("never presents a missing measurement as zero", () => {
    for (const text of [formatPercent(null), formatDuration(null), formatUsd(null)]) expect(text).not.toMatch(/0/);
  });
});
