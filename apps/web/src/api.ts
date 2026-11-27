import { useEffect, useState } from "react";

export type Status = "queued" | "extracting" | "extracted" | "failed";

export interface Version {
  id: number;
  number: number;
  status: Status;
  lastError: string | null;
}

export interface DocumentSummary {
  id: string;
  type: string;
  title: string;
  currentVersion: Version;
}

export interface ValueItem {
  id: number;
  fieldKey: string;
  value: string | null;
  evidenceQuote: string | null;
  gapReason: string | null;
}

export interface DocumentDetail extends DocumentSummary {
  versions: Version[];
  values: { versionNumber: number; items: ValueItem[] } | null;
}

const POLL_MS = 2000;

function errorText(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  if ("message" in body && typeof body.message === "string") return body.message;
  if ("error" in body && typeof body.error === "string") return body.error;
  return undefined;
}

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init);
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw new Error(errorText(body) ?? `${res.status} ${res.statusText}`);
  return body as T;
}

export const uploadDocument = (form: FormData) =>
  request<{ documentId: string }>("/documents", { method: "POST", body: form });

export const retryVersion = (versionId: number) =>
  request<unknown>(`/versions/${versionId}/retry`, { method: "POST" });

// `busy` must be a stable reference (module level), or every render restarts the fetch.
export function usePolled<T>(path: string, busy: (data: T) => boolean) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    let polling = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const next = await request<T>(path);
        if (!alive) return;
        setData(next);
        setError(undefined);
        polling = busy(next);
      } catch (e) {
        if (!alive) return;
        setError(errorMessage(e));
      }
      // A failed request leaves `polling` as it was, so an API restart mid-extraction doesn't stop updates.
      if (polling) timer = setTimeout(() => void load(), POLL_MS);
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [path, busy, tick]);

  return { data, error, reload: () => setTick((t) => t + 1) };
}
