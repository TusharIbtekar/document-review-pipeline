import { type FormEvent, useState } from "react";
import {
  type DocumentDetail,
  errorMessage,
  retryVersion,
  type ReviewInput,
  reviewValue,
  uploadVersion,
  usePolled,
  type ValueItem,
  type Version,
} from "./api";
import { StatusBadge } from "./DocumentList";
import {
  countProgress,
  describeReview,
  displayState,
  humanize,
  inProgress,
  previousShown,
  shouldPoll,
  stateLabel,
  valueRows,
} from "./logic";

const busy = (doc: DocumentDetail) => shouldPoll(doc.versions);

export function DocumentPage({ id, version }: { id: string; version: number | undefined }) {
  const path = version === undefined ? `/documents/${id}` : `/documents/${id}?version=${version}`;
  const { data: doc, error, reload } = usePolled<DocumentDetail>(path, busy);
  const readOnly = version !== undefined;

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
          {readOnly ? (
            <p className="notice">
              <strong>Read-only: version {version}.</strong> Its values and reviews as they were; nothing can be
              changed here. <a href={`#/documents/${doc.id}`}>Go to the current version</a>
            </p>
          ) : (
            <>
              {doc.values && <Summary items={doc.values.items} />}
              <VersionState key={doc.currentVersion.id} version={doc.currentVersion} onRetried={reload} />
            </>
          )}
          <Values doc={doc} readOnly={readOnly} onReviewed={reload} />
          <Versions doc={doc} />
          {!readOnly && <UploadVersion documentId={doc.id} onUploaded={reload} />}
        </>
      )}
    </main>
  );
}

function Summary({ items }: { items: ValueItem[] }) {
  const p = countProgress(items);
  return (
    <div className={p.pending > 0 ? "summary summary-pending" : "summary summary-done"} role="status">
      <p className="summary-count">
        {p.pending > 0 ? `${p.pending} of ${p.total} values need review` : `All ${p.total} values reviewed`}
      </p>
      <p>
        {p.approved} approved, {p.corrected} corrected, {p.carriedOver} carried over
      </p>
    </div>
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

function Values({ doc, readOnly, onReviewed }: { doc: DocumentDetail; readOnly: boolean; onReviewed: () => void }) {
  if (!doc.values) return <p className="muted">No extracted values yet.</p>;
  const older = !readOnly && doc.values.versionNumber < doc.currentVersion.number;

  return (
    <section>
      <h2>
        Values from version {doc.values.versionNumber}
        {older && <span className="tag">Older version</span>}
      </h2>
      {older && (
        <p className="notice">
          Version {doc.currentVersion.number} has no values yet, so these come from version{" "}
          {doc.values.versionNumber}. They can still be reviewed.
        </p>
      )}
      <table className="values">
        <thead>
          <tr>
            <th scope="col">Field</th>
            <th scope="col">Value</th>
            <th scope="col">Evidence</th>
            <th scope="col">Review</th>
          </tr>
        </thead>
        <tbody>
          {valueRows(doc.type, doc.values.items).map((row) =>
            row.item ? (
              <ValueRow
                // The id remounts the row when a new version replaces its value, so an open correction can't post to it.
                key={`${row.fieldKey}:${row.item.id}`}
                fieldKey={row.fieldKey}
                item={row.item}
                readOnly={readOnly}
                onReviewed={onReviewed}
              />
            ) : (
              <tr key={row.fieldKey} className="row-pending row-gap">
                <th scope="row">{humanize(row.fieldKey)}</th>
                <td>
                  <span className="gap-label">No value</span>
                  <span className="gap-reason">Not returned by the extraction</span>
                </td>
                <td>
                  <span className="muted">No quote</span>
                </td>
                <td />
              </tr>
            ),
          )}
        </tbody>
      </table>
    </section>
  );
}

function ValueRow(props: { fieldKey: string; item: ValueItem; readOnly: boolean; onReviewed: () => void }) {
  const { fieldKey, item, readOnly, onReviewed } = props;
  const { state, gap } = displayState(item);
  const corrected = item.review?.action === "correct" ? item.review.correctedValue : null;
  const previous = previousShown(item);

  return (
    <tr className={gap ? `row-${state} row-gap` : `row-${state}`}>
      <th scope="row">{humanize(fieldKey)}</th>
      <td>
        {gap ? (
          <>
            <span className="gap-label">No value</span>
            <span className="gap-reason">{item.gapReason}</span>
          </>
        ) : corrected === null ? (
          item.value
        ) : (
          <span className="muted">extracted {item.value},</span>
        )}
        {corrected !== null && (
          <div>
            corrected to <strong>{corrected}</strong>
          </div>
        )}
        {previous && (
          <p className="previous">
            v{previous.versionNumber}: {describeReview(previous.value, previous.review)}
            {previous.review?.note && <span className="note">Note: {previous.review.note}</span>}
          </p>
        )}
      </td>
      <td>
        {!gap && item.evidenceQuote ? (
          <blockquote className="quote">{item.evidenceQuote}</blockquote>
        ) : (
          <span className="muted">No quote</span>
        )}
        {previous && previous.value !== null && previous.evidenceQuote && (
          <div className="previous">
            v{previous.versionNumber} quote
            <blockquote className="quote">{previous.evidenceQuote}</blockquote>
          </div>
        )}
      </td>
      <td>
        <span className={`state state-${state}`}>{stateLabel(item, readOnly)}</span>
        {item.review?.note && <span className="note">Note: {item.review.note}</span>}
        {!readOnly && <ReviewActions item={item} label={humanize(fieldKey)} gap={gap} onReviewed={onReviewed} />}
      </td>
    </tr>
  );
}

function ReviewActions(props: { item: ValueItem; label: string; gap: boolean; onReviewed: () => void }) {
  const { item, label, gap, onReviewed } = props;
  const [correcting, setCorrecting] = useState(false);
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);

  async function send(review: ReviewInput) {
    setSending(true);
    setError(undefined);
    try {
      await reviewValue(item.id, review);
      setCorrecting(false);
      setValue("");
      setNote("");
      onReviewed();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSending(false);
    }
  }

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void send({ action: "correct", correctedValue: value.trim(), note: note.trim() || undefined });
  }

  const approveText = gap ? "Confirm absent" : "Approve";
  return (
    <>
      {correcting ? (
        <form className="review-form" onSubmit={submit}>
          <label>
            Corrected value
            <input type="text" value={value} onChange={(e) => setValue(e.target.value)} required autoFocus />
          </label>
          <label>
            Note (optional)
            <input type="text" value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div className="actions">
            <button type="submit" disabled={sending || !value.trim()}>
              {sending ? "Saving..." : "Save correction"}
            </button>
            <button type="button" onClick={() => setCorrecting(false)} disabled={sending}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div className="actions">
          <button
            type="button"
            aria-label={`${approveText} ${label}`}
            onClick={() => void send({ action: "approve" })}
            disabled={sending}
          >
            {approveText}
          </button>
          <button type="button" aria-label={`Correct ${label}`} onClick={() => setCorrecting(true)} disabled={sending}>
            Correct
          </button>
        </div>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function Versions({ doc }: { doc: DocumentDetail }) {
  const reviewable = doc.versions.findLast((v) => v.status === "extracted")?.number;
  const link = (v: Version) => {
    if (v.number === doc.values?.versionNumber) return <span className="muted">Shown above</span>;
    if (v.status !== "extracted") return null;
    if (v.number === reviewable) return <a href={`#/documents/${doc.id}`}>Review current values</a>;
    return <a href={`#/documents/${doc.id}?version=${v.number}`}>View read-only</a>;
  };

  return (
    <section>
      <h2>Versions</h2>
      <ul className="versions">
        {doc.versions.map((v) => (
          <li key={v.id}>
            Version {v.number} <StatusBadge status={v.status} /> {link(v)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function UploadVersion({ documentId, onUploaded }: { documentId: string; onUploaded: () => void }) {
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    setSending(true);
    setError(undefined);
    try {
      await uploadVersion(documentId, new FormData(form));
      form.reset();
      onUploaded();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="upload">
      <h2>Upload a new version</h2>
      <form onSubmit={(e) => void submit(e)}>
        <label>
          PDF
          <input name="file" type="file" accept="application/pdf,.pdf" required />
        </label>
        <button type="submit" disabled={sending}>
          {sending ? "Uploading..." : "Upload version"}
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
