import React from "react";
import Link from "next/link";
import { buttonClass } from "@/components/ui/Button";

export function UnauthorizedState() {
  return (
    <div role="alert" className="w-full max-w-sm rounded-md border border-line bg-surface p-6 text-center">
      <p className="text-md font-semibold text-ink">Authentication required</p>
      <p className="mt-1 text-sm text-ink-3">Your session is missing or has expired. Sign in to continue.</p>
      <Link href="/login" className={buttonClass("primary", "md", "mt-4")}>
        Sign in
      </Link>
    </div>
  );
}
