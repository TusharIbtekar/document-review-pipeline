import { DOCUMENT_TYPES } from "@drp/core";
import { type FormEvent, useState } from "react";
import { type DocumentSummary, errorMessage, type Progress, uploadDocument, usePolled, type Version } from "./api";
import { humanize, needsAttention, progressText, shouldPoll, statusLabel } from "./logic";

const busy = (docs: (DocumentSummary & { progress: Progress })[]) => shouldPoll(docs.map((d) => d.currentVersion));

export function StatusBadge({ version }: { version: Pick<Version, "status" | "stalled"> }) {
  return (
    <span className={`status status-${version.stalled ? "stalled" : version.status}`}>{statusLabel(version)}</span>
  );
}

export function DocumentList() {
  const { data: docs, error, reload } = usePolled("/documents", busy);
  const [onlyAttention, setOnlyAttention] = useState(false);
  const attention = docs?.filter(needsAttention) ?? [];
  const shown = onlyAttention ? attention : docs;

  return (
    <main>
      <h1>Documents</h1>
      {error && (
        <p className="alert" role="alert">
          Could not load documents: {error}{" "}
          <button type="button" onClick={reload}>
            Try again
          </button>
        </p>
      )}
      {docs && docs.length === 0 && <p className="muted">No documents yet. Upload a PDF below.</p>}
      {docs && docs.length > 0 && (
        <label className="filter">
          <input type="checkbox" checked={onlyAttention} onChange={(e) => setOnlyAttention(e.currentTarget.checked)} />
          Only documents that need attention ({attention.length})
        </label>
      )}
      {shown && shown.length === 0 && onlyAttention && <p className="muted">Nothing needs attention</p>}
      {shown && shown.length > 0 && (
        <table className="stack">
          <thead>
            <tr>
              <th scope="col">Title</th>
              <th scope="col">Type</th>
              <th scope="col">Version</th>
              <th scope="col">Status</th>
              <th scope="col">Review</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((d) => (
              <tr key={d.id} className={d.currentVersion.status === "failed" ? "row-failed" : undefined}>
                <td>
                  <a href={`#/documents/${d.id}`}>{d.title}</a>
                </td>
                <td data-label="Type">{humanize(d.type)}</td>
                <td data-label="Version">{d.currentVersion.number}</td>
                <td data-label="Status">
                  <StatusBadge version={d.currentVersion} />
                  {d.currentVersion.status === "failed" && d.currentVersion.lastError && (
                    <div className="error-text">{d.currentVersion.lastError}</div>
                  )}
                </td>
                <td data-label="Review" className={d.progress.pending > 0 ? "progress-pending" : undefined}>
                  {progressText(d.progress)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <UploadForm />
    </main>
  );
}

function UploadForm() {
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [hasFile, setHasFile] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setSending(true);
    setError(undefined);
    try {
      const { documentId } = await uploadDocument(form);
      location.hash = `#/documents/${documentId}`;
    } catch (err) {
      setError(errorMessage(err));
      setSending(false);
    }
  }

  return (
    <section className="upload">
      <h2>Upload a new document</h2>
      <p className="muted">A revised PDF of an existing document goes on that document's page, as a new version</p>
      <form onSubmit={(e) => void submit(e)}>
        <label>
          Type
          <select name="type" required>
            {DOCUMENT_TYPES.map((t) => (
              <option key={t} value={t}>
                {humanize(t)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Title (optional)
          <input name="title" type="text" />
        </label>
        <label>
          PDF
          <input
            name="file"
            type="file"
            accept="application/pdf,.pdf"
            required
            onChange={(e) => setHasFile(Boolean(e.currentTarget.files?.length))}
          />
        </label>
        <button type="submit" disabled={sending || !hasFile}>
          {sending ? "Uploading..." : "Upload"}
        </button>
      </form>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
