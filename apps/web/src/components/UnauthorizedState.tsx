import React from "react";
import Link from "next/link";
import { ShieldAlert } from "lucide-react";

export interface UnauthorizedStateProps {
  title?: string;
  message?: string;
  loginHref?: string;
  actionLabel?: string;
}

export function UnauthorizedState({
  title = "Authentication required",
  message = "Your session is missing or has expired. Sign in to access IncidentIQ operations.",
  loginHref = "/login",
  actionLabel = "Sign in",
}: UnauthorizedStateProps) {
  return (
    <div
      role="alert"
      className="mx-auto max-w-lg rounded-lg border border-amber-300 bg-amber-50 p-6 text-amber-950"
    >
      <div className="flex items-start gap-3">
        <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-800" aria-hidden="true" />
        <div>
          <h2 className="text-base font-semibold text-amber-950">{title}</h2>
          <p className="mt-1 text-sm text-amber-900">{message}</p>
          <div className="mt-4">
            <Link
              href={loginHref}
              className="inline-flex items-center rounded-md bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-slate-900 focus:ring-offset-2"
            >
              {actionLabel}
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
