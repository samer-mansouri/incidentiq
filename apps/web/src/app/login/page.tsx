"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Info, Lock, Terminal } from "lucide-react";
import { ApiClientError, getApiBaseUrl } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";

interface FieldErrors {
  email?: string;
  password?: string;
}

function validateForm(email: string, password: string): FieldErrors {
  const errors: FieldErrors = {};
  const trimmedEmail = email.trim();
  if (!trimmedEmail) {
    errors.email = "Email address is required.";
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
    errors.email = "Enter a valid email address.";
  }

  if (!password) {
    errors.password = "Password is required.";
  } else if (password.length < 8) {
    errors.password = "Password must be at least 8 characters.";
  }
  return errors;
}

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { status, login } = useAuth();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<{
    message: string;
    code?: string;
    correlationId?: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const nextPath = searchParams.get("next") || "/";

  useEffect(() => {
    if (status === "authenticated") {
      router.replace(nextPath.startsWith("/") ? nextPath : "/");
    }
  }, [status, nextPath, router]);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setSubmitError(null);

    const errors = validateForm(email, password);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      return;
    }

    setSubmitting(true);
    try {
      await login({ email: email.trim(), password });
      router.replace(nextPath.startsWith("/") ? nextPath : "/");
    } catch (err) {
      if (err instanceof ApiClientError) {
        setSubmitError({
          message: err.message,
          code: err.code,
          correlationId: err.correlationId,
        });
      } else {
        setSubmitError({
          message: err instanceof Error ? err.message : "Sign-in failed. Please try again.",
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col justify-center bg-slate-50 px-4 py-10 sm:px-6">
      <div className="mx-auto w-full max-w-md space-y-6">
        {/* Header */}
        <div className="text-center">
          <div className="mx-auto inline-flex h-11 w-11 items-center justify-center rounded-lg bg-slate-900 text-emerald-400">
            <Terminal className="h-6 w-6" aria-hidden="true" />
          </div>
          <h1 className="mt-4 text-2xl font-semibold tracking-tight text-slate-950">
            Sign in to IncidentIQ
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Operations console for service health and incident investigation.
          </p>
        </div>

        {/* Sign-in Card */}
        <div className="rounded-lg border border-slate-200 bg-white p-6 shadow-sm">
          {submitError && (
            <div className="mb-5">
              <ErrorState
                title="Sign-in failed"
                message={submitError.message}
                code={submitError.code}
                correlationId={submitError.correlationId}
              />
            </div>
          )}

          <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
            <div>
              <label
                htmlFor="login-email"
                className="block text-sm font-medium text-slate-900"
              >
                Email address
              </label>
              <input
                id="login-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (fieldErrors.email) {
                    setFieldErrors((prev) => ({ ...prev, email: undefined }));
                  }
                }}
                aria-invalid={Boolean(fieldErrors.email)}
                aria-describedby={fieldErrors.email ? "login-email-error" : undefined}
                placeholder="operator@incidentiq.local"
                className="mt-1.5 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
              />
              {fieldErrors.email && (
                <p id="login-email-error" className="mt-1 text-xs font-medium text-red-700">
                  {fieldErrors.email}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="login-password"
                className="block text-sm font-medium text-slate-900"
              >
                Password
              </label>
              <input
                id="login-password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (fieldErrors.password) {
                    setFieldErrors((prev) => ({ ...prev, password: undefined }));
                  }
                }}
                aria-invalid={Boolean(fieldErrors.password)}
                aria-describedby={fieldErrors.password ? "login-password-error" : undefined}
                placeholder="Enter your password"
                className="mt-1.5 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
              />
              {fieldErrors.password && (
                <p id="login-password-error" className="mt-1 text-xs font-medium text-red-700">
                  {fieldErrors.password}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-slate-900 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Lock className="h-4 w-4" aria-hidden="true" />
              <span>{submitting ? "Signing in..." : "Sign in"}</span>
            </button>
          </form>
        </div>

        {/* Demo Sign-in Explanation */}
        <section
          aria-labelledby="demo-signin-heading"
          className="rounded-lg border border-slate-200 bg-slate-100 p-4 text-xs text-slate-700"
        >
          <div className="flex items-start gap-2.5">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-slate-700" aria-hidden="true" />
            <div className="space-y-1.5">
              <h2 id="demo-signin-heading" className="font-semibold text-slate-900">
                Local &amp; Demo Sign-In
              </h2>
              <p>
                Authentication is enforced by the Platform API using project-scoped RBAC. Use the
                seeded operator credentials configured for your local environment or provided by your
                administrator.
              </p>
              <p className="font-mono text-[11px] text-slate-600">
                API Endpoint: {getApiBaseUrl()}
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
          <div className="w-full max-w-md">
            <LoadingState label="Loading sign-in" />
          </div>
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
