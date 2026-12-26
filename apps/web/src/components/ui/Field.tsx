"use client";

import React, { useEffect, useId, useState } from "react";
import { Search, X } from "lucide-react";
import { cx } from "@/components/ui/cx";

export const controlClass =
  "h-8 w-full rounded border border-line-strong bg-surface px-2.5 text-sm text-ink placeholder:text-ink-3 " +
  "focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent disabled:cursor-not-allowed disabled:bg-sunken disabled:text-ink-3 " +
  "aria-[invalid=true]:border-critical";

export interface FieldProps {
  label: string;
  hint?: React.ReactNode;
  error?: string;
  hideLabel?: boolean;
  className?: string;
  children: (props: { id: string; "aria-describedby"?: string; "aria-invalid"?: boolean }) => React.ReactNode;
}

/** Label, hint and error wiring shared by every form control. */
export function Field({ label, hint, error, hideLabel, className, children }: FieldProps) {
  const id = useId();
  const noteId = `${id}-note`;
  return (
    <div className={className}>
      <label htmlFor={id} className={hideLabel ? "sr-only" : "mb-1 block text-xs font-medium text-ink-2"}>
        {label}
      </label>
      {children({
        id,
        "aria-describedby": error || hint ? noteId : undefined,
        "aria-invalid": error ? true : undefined,
      })}
      {error ? (
        <p id={noteId} className="mt-1 text-xs font-medium text-critical">
          {error}
        </p>
      ) : hint ? (
        <p id={noteId} className="mt-1 text-xs text-ink-3">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export interface SelectFieldProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  hint?: React.ReactNode;
  hideLabel?: boolean;
  disabled?: boolean;
  className?: string;
}

export function SelectField({ label, value, onChange, options, hint, hideLabel, disabled, className }: SelectFieldProps) {
  return (
    <Field label={label} hint={hint} hideLabel={hideLabel} className={className}>
      {(props) => (
        <select {...props} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={controlClass}>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

export interface TextFieldProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: React.ReactNode;
  error?: string;
  hideLabel?: boolean;
  className?: string;
  mono?: boolean;
}

export function TextField({ label, value, onChange, hint, error, hideLabel, className, mono, ...input }: TextFieldProps) {
  return (
    <Field label={label} hint={hint} error={error} hideLabel={hideLabel} className={className}>
      {(props) => (
        <input
          {...input}
          {...props}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={cx(controlClass, mono && "font-mono text-xs")}
        />
      )}
    </Field>
  );
}

export interface SearchFieldProps {
  label: string;
  value: string;
  onCommit: (value: string) => void;
  placeholder?: string;
  className?: string;
}

/** Text filter that applies shortly after typing stops, or immediately on Enter. */
export function SearchField({ label, value, onCommit, placeholder, className }: SearchFieldProps) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (draft.trim() === value) return;
    const timer = window.setTimeout(() => onCommit(draft.trim()), 350);
    return () => window.clearTimeout(timer);
    // Only a new draft restarts the delay; the commit callback may change identity freely.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  return (
    <Field label={label} hideLabel className={cx("relative", className)}>
      {(props) => (
        <>
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-ink-3" aria-hidden="true" />
          <input
            {...props}
            type="text"
            role="searchbox"
            value={draft}
            placeholder={placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onCommit(draft.trim());
            }}
            className={cx(controlClass, "pl-8 pr-8")}
          />
          {draft && (
            <button
              type="button"
              aria-label={`Clear ${label.toLowerCase()}`}
              onClick={() => {
                setDraft("");
                onCommit("");
              }}
              className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded text-ink-3 hover:text-ink"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </>
      )}
    </Field>
  );
}
