"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiClientError } from "@/lib/api-client";

export interface ResourceError {
  message: string;
  code?: string;
  correlationId?: string;
}

export function toResourceError(err: unknown, fallback = "The request could not be completed."): ResourceError {
  if (err instanceof ApiClientError) {
    return { message: err.message, code: err.code, correlationId: err.correlationId };
  }
  return { message: err instanceof Error ? err.message : fallback };
}

export interface Resource<T> {
  data: T | null;
  error: ResourceError | null;
  /** True only while there is nothing to show yet. */
  loading: boolean;
  /** True while a request is in flight over existing data. */
  refreshing: boolean;
  reload: () => Promise<void>;
  setData: (value: T) => void;
}

/**
 * Loads data for `key`, reloading when it changes. A null key means there is
 * nothing to load. Responses for a superseded key are discarded.
 */
export function useResource<T>(
  key: string | null,
  load: () => Promise<T>,
  { pollMs }: { pollMs?: number | null } = {}
): Resource<T> {
  const [state, setState] = useState<{ key: string | null; data: T | null; error: ResourceError | null; busy: boolean }>({
    key: null,
    data: null,
    error: null,
    busy: false,
  });
  const loadRef = useRef(load);
  loadRef.current = load;
  const sequence = useRef(0);

  const run = useCallback(async () => {
    if (key === null) return;
    const ticket = ++sequence.current;
    setState((prev) => (prev.key === key ? { ...prev, busy: true } : { key, data: null, error: null, busy: true }));
    try {
      const data = await loadRef.current();
      if (ticket === sequence.current) setState({ key, data, error: null, busy: false });
    } catch (err) {
      if (ticket === sequence.current) {
        setState((prev) => ({ key, data: prev.data, error: toResourceError(err), busy: false }));
      }
    }
  }, [key]);

  useEffect(() => {
    void run();
    return () => {
      sequence.current += 1;
    };
  }, [run]);

  useEffect(() => {
    if (!pollMs || key === null) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void run();
    }, pollMs);
    return () => window.clearInterval(timer);
  }, [pollMs, key, run]);

  const setData = useCallback(
    (data: T) => {
      sequence.current += 1;
      setState({ key, data, error: null, busy: false });
    },
    [key]
  );

  const current = state.key === key ? state : { data: null, error: null, busy: key !== null };
  return {
    data: current.data,
    error: current.error,
    loading: key !== null && current.data === null && current.error === null,
    refreshing: current.busy && current.data !== null,
    reload: run,
    setData,
  };
}
