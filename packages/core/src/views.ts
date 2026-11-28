// The API's response bodies: @drp/db builds them, the web app reads them as JSON.

export type VersionStatus = "queued" | "extracting" | "extracted" | "failed";

export interface VersionSummary {
  id: number;
  number: number;
  status: VersionStatus;
  lastError: string | null;
  stalled: boolean;
}

export interface ReviewView {
  id: number;
  action: "approve" | "correct";
  correctedValue: string | null;
  note: string | null;
  origin: "reviewer" | "carried_over";
  createdAt: string;
}

export interface Progress {
  versionNumber: number | null;
  total: number;
  pending: number;
  approved: number;
  corrected: number;
  carriedOver: number;
}

export interface ValueView {
  id: number;
  fieldKey: string;
  value: string | null;
  evidenceQuote: string | null;
  gapReason: string | null;
  review: ReviewView | null;
  changed: boolean;
  previous: {
    versionNumber: number;
    value: string | null;
    evidenceQuote: string | null;
    gapReason: string | null;
    review: ReviewView | null;
  } | null;
}

export interface DocumentListItem {
  id: string;
  type: string;
  title: string;
  currentVersion: VersionSummary;
  progress: Progress;
}

export interface DocumentView {
  id: string;
  type: string;
  title: string;
  currentVersion: VersionSummary;
  versions: VersionSummary[];
  values: { versionNumber: number; text: string | null; items: ValueView[] } | null;
}

export interface RunView {
  id: number;
  attempt: number;
  createdAt: string;
  error: string | null;
  prompt: string | null;
  rawResponse: string | null;
}
