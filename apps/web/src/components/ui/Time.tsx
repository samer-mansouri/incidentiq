"use client";

import React, { useEffect, useState } from "react";
import { formatClock, formatDateTime, formatRelative } from "@/lib/format";

/** Timestamp in the viewer's time zone; hovering shows the exact ISO value. */
export function Time({ value, format = "datetime" }: { value?: string | null; format?: "datetime" | "clock" | "relative" }) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (format !== "relative") return;
    const timer = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(timer);
  }, [format]);
  if (!value) return <span>—</span>;
  const text = format === "relative" ? formatRelative(value) : format === "clock" ? formatClock(value, true) : formatDateTime(value);
  return (
    <time dateTime={value} title={value} className="num whitespace-nowrap">
      {text}
    </time>
  );
}
