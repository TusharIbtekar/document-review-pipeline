import { useEffect, useState } from "react";
import { pollDelay } from "./logic";

export type Status = "queued" | "extracting" | "extracted" | "failed";

export interface Version {
  id: number;
  number: number;
  status: Status;
  lastError: string | null;
  stalled: boolean;
}

export interface DocumentSummary {
  id: string;
  type: string;
  title: string;
  currentVersion: Version;
}

export interface Progress {
  versionNumber: number | null;
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
}

export interface Review {
  id: number;
  action: "approve" | "correct";
  correctedValue: string | null;
  note: string | null;
  origin: "reviewer" | "carried_over";
  createdAt: string;
}

export interface ValueItem {
  id: number;
  fieldKey: string;
  value: string | null;
  evidenceQuote: string | null;
  gapReason: string | null;
  review: Review | null;
  changed: boolean;
  previous: {
    versionNumber: number;
    value: string | null;
    evidenceQuote: string | null;
    gapReason: string | null;
    review: Review | null;
  } | null;
}

export interface DocumentDetail extends DocumentSummary {
  versions: Version[];
  values: { versionNumber: number; text: string | null; items: ValueItem[] } | null;
}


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

export const uploadVersion = (documentId: string, form: FormData) =>
  request<{ versionNumber: number }>(`/documents/${documentId}/versions`, { method: "POST", body: form });

export type ReviewInput = { action: "approve" } | { action: "correct"; correctedValue: string; note?: string };

export const reviewValue = (valueId: number, review: ReviewInput) =>
  request<Review>(`/values/${valueId}/review`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(review),
  });

export interface Run {
  id: number;
  attempt: number;
  createdAt: string;
  error: string | null;
  prompt: string | null;
  rawResponse: string | null;
}

export const fetchRuns = (versionId: number) => request<Run[]>(`/versions/${versionId}/runs`);

export const retryVersion = (versionId: number) =>
  request<unknown>(`/versions/${versionId}/retry`, { method: "POST" });

// `busy` must be a stable reference (module level), or every render restarts the fetch.
export function usePolled<T>(path: string, busy: (data: T) => boolean) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    let busyNow = false;
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (loading) return;
      loading = true;
      clearTimeout(timer);
      try {
        const next = await request<T>(path);
        if (!alive) return;
        setData(next);
        setError(undefined);
        busyNow = busy(next);
      } catch (e) {
        if (!alive) return;
        setError(errorMessage(e));
      } finally {
        loading = false;
      }
      // A failed request keeps the last busy state, so an API restart mid-extraction keeps the fast pace.
      timer = setTimeout(() => {
        if (document.visibilityState === "visible") void load();
      }, pollDelay(busyNow));
    };
    const onReturn = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [path, busy, tick]);

  return { data, error, reload: () => setTick((t) => t + 1) };
}
