import { useState } from "react";
import { type DocumentDetail, errorMessage, retryVersion, usePolled, type ValueItem, type Version } from "./api";
import { StatusBadge } from "./DocumentList";
import { humanize, inProgress, shouldPoll, valueRows } from "./logic";

const busy = (doc: DocumentDetail) => shouldPoll(doc.versions);

export function DocumentPage({ id }: { id: string }) {
  const { data: doc, error, reload } = usePolled<DocumentDetail>(`/documents/${id}`, busy);

  return (
    <main>
      <a href="#/">All documents</a>
      {error && (
        <p className="alert" role="alert">
          Could not load the document: {error}{" "}
          <button type="button" onClick={reload}>
            Try again
          </button>
        </p>
      )}
      {doc && (
        <>
          <header>
            <h1>{doc.title}</h1>
            <p className="meta">
              {humanize(doc.type)}, version {doc.currentVersion.number}{" "}
              <StatusBadge status={doc.currentVersion.status} />
            </p>
          </header>
          <VersionState key={doc.currentVersion.id} version={doc.currentVersion} onRetried={reload} />
          <Values doc={doc} />
        </>
      )}
    </main>
  );
}

function VersionState({ version, onRetried }: { version: Version; onRetried: () => void }) {
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);

  async function retry() {
    setSending(true);
    setError(undefined);
    try {
      await retryVersion(version.id);
      onRetried();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSending(false);
    }
  }

  if (inProgress(version.status)) {
    return (
      <p className="notice" role="status">
        Version {version.number} is {version.status === "queued" ? "queued for extraction" : "being extracted"}.
        This page updates on its own.
      </p>
    );
  }
  if (version.status !== "failed") return null;
  return (
    <div className="alert" role="alert">
      <p>
        <strong>Extraction of version {version.number} failed:</strong> {version.lastError ?? "no reason recorded"}
      </p>
      <button type="button" onClick={() => void retry()} disabled={sending}>
        {sending ? "Retrying..." : "Retry extraction"}
      </button>
      {error && <p className="error-text">Retry failed: {error}</p>}
    </div>
  );
}

function Values({ doc }: { doc: DocumentDetail }) {
  if (!doc.values) return <p className="muted">No extracted values yet.</p>;
  const older = doc.values.versionNumber < doc.currentVersion.number;

  return (
    <section>
      <h2>
        Values from version {doc.values.versionNumber}
        {older && <span className="tag">Older version</span>}
      </h2>
      {older && (
        <p className="notice">
          Version {doc.currentVersion.number} has no values yet, so these come from version{" "}
          {doc.values.versionNumber}.
        </p>
      )}
      <table className="values">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Value</th>
            <th scope="col">Evidence</th>
          </tr>
        </thead>
        <tbody>
          {valueRows(doc.type, doc.values.items).map((row) => (
            <ValueRow key={row.fieldKey} fieldKey={row.fieldKey} item={row.item} />
          ))}
        </tbody>
      </table>
    </section>
  );
}

function ValueRow({ fieldKey, item }: { fieldKey: string; item: ValueItem | undefined }) {
  const gap = !item || item.value === null;
  return (
    <tr className={gap ? "row-gap" : undefined}>
      <th scope="row">{humanize(fieldKey)}</th>
      <td>
        {gap ? (
          <>
            <span className="gap-label">No value</span>
            <span className="gap-reason">{item ? item.gapReason : "Not returned by the extraction"}</span>
          </>
        ) : (
          item.value
        )}
      </td>
      <td>
        {!gap && item.evidenceQuote ? (
          <blockquote className="quote">{item.evidenceQuote}</blockquote>
        ) : (
          <span className="muted">No quote</span>
        )}
      </td>
    </tr>
  );
}
