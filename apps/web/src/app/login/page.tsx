"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ApiClientError, getApiBaseUrl } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { safeNextPath } from "@/lib/access";
import { BrandMark } from "@/components/BrandMark";
import { ErrorState } from "@/components/ErrorState";
import { LoadingState } from "@/components/LoadingState";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/Field";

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

  const nextPath = safeNextPath(searchParams.get("next"));

  useEffect(() => {
    if (status === "authenticated") {
      router.replace(nextPath);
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
      router.replace(nextPath);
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
    <main className="grid min-h-screen lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <div className="flex flex-col justify-center px-5 py-10 sm:px-12">
        <div className="mx-auto w-full max-w-sm">
          <p className="flex items-center gap-2 text-md font-semibold">
            <BrandMark className="h-7 w-7" />
            IncidentIQ
          </p>
          <h1 className="mt-10 text-2xl font-semibold tracking-tight text-ink">Sign in</h1>
          <p className="mt-1 text-sm text-ink-3">Use the account your administrator gave you.</p>

          <form onSubmit={(e) => void handleSubmit(e)} noValidate className="mt-6 space-y-4">
            {submitError && (
              <ErrorState
                title="Sign-in failed"
                message={submitError.message}
                code={submitError.code}
                correlationId={submitError.correlationId}
              />
            )}
            <TextField
              label="Email address"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              error={fieldErrors.email}
              onChange={(value) => {
                setEmail(value);
                setFieldErrors((prev) => ({ ...prev, email: undefined }));
              }}
            />
            <TextField
              label="Password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              error={fieldErrors.password}
              onChange={(value) => {
                setPassword(value);
                setFieldErrors((prev) => ({ ...prev, password: undefined }));
              }}
            />
            <Button type="submit" variant="primary" disabled={submitting} className="w-full">
              {submitting ? "Signing in…" : "Sign in"}
            </Button>
          </form>

          <section aria-labelledby="demo-signin-heading" className="mt-8 border-t border-line pt-4 text-xs text-ink-3">
            <h2 id="demo-signin-heading" className="font-medium text-ink-2">
              Local &amp; Demo Sign-In
            </h2>
            <p className="mt-1">
              Local installations use the accounts created when the database was seeded. Your role in each
              project decides what you can change.
            </p>
            <p className="mt-1.5 break-all font-mono text-2xs">API {getApiBaseUrl()}</p>
          </section>
        </div>
      </div>

      <aside className="hidden border-l border-line bg-surface lg:flex lg:flex-col lg:justify-center lg:px-16">
        <svg viewBox="0 0 560 120" className="w-full max-w-xl" aria-hidden="true">
          <path d="M0 84H560" className="stroke-line" />
          <path
            d="M0 78l24-4 22 6 26-5 24 3 26-4 22 5 24-3 20 4 18-50 16-14 20 8 16-10 18 22 20 30 24 10 26-4 24 5 26-3 24 4 26-4 24 3 24-3 26 2"
            fill="none"
            className="stroke-accent"
            strokeWidth="2.5"
            strokeLinejoin="round"
          />
        </svg>
        <p className="mt-10 max-w-md text-xl font-semibold leading-7 tracking-tight text-ink">
          From the first failed request to a reviewed cause.
        </p>
        <dl className="mt-6 max-w-md space-y-4 text-sm">
          <div>
            <dt className="font-medium text-ink">Observed</dt>
            <dd className="text-ink-2">Logs, traces and detector results, kept as they were recorded.</dd>
          </div>
          <div>
            <dt className="font-medium text-ink">Inferred</dt>
            <dd className="text-ink-2">Ranked hypotheses that cite the evidence behind them, or a clear abstention.</dd>
          </div>
          <div>
            <dt className="font-medium text-ink">Decided</dt>
            <dd className="text-ink-2">Accepted, corrected or rejected by a person. Nothing is changed automatically.</dd>
          </div>
        </dl>
      </aside>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center p-4">
          <LoadingState label="Loading sign-in" />
        </div>
      }
    >
      <LoginForm />
    </Suspense>
  );
}
