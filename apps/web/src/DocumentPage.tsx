import { type FormEvent, useEffect, useRef, useState } from "react";
import {
  type DocumentDetail,
  errorMessage,
  fetchRuns,
  retryVersion,
  type ReviewInput,
  reviewValue,
  type Run,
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
  quoteView,
  shouldPoll,
  splitAt,
  stateLabel,
  valueRows,
  prettyJson,
  type RunOutcome,
  runOutcome,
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
          <header className="doc-header">
            <div>
              <h1>{doc.title}</h1>
              <p className="meta">
                {humanize(doc.type)}, version {doc.currentVersion.number}
                <StatusBadge version={doc.currentVersion} />
              </p>
            </div>
            {!readOnly && <UploadVersion documentId={doc.id} onUploaded={reload} />}
          </header>
          {readOnly ? (
            <p className="notice">
              <strong>Read-only: version {version}.</strong> Its values and reviews as they were; nothing can be
              changed here. <a href={`#/documents/${doc.id}`}>Go to the current version</a>
            </p>
          ) : (
            <>
              <VersionState key={doc.currentVersion.id} version={doc.currentVersion} onRetried={reload} />
              {doc.values && <Summary items={doc.values.items} />}
            </>
          )}
          <Values doc={doc} readOnly={readOnly} onReviewed={reload} />
          <Versions doc={doc} />
          <ExtractionLog versions={doc.versions} />
        </>
      )}
    </main>
  );
}

function Summary({ items }: { items: ValueItem[] }) {
  const p = countProgress(items);
  const breakdown = [
    [p.approved, "approved"],
    [p.corrected, "corrected"],
    [p.carriedOver, "carried over"],
  ]
    .filter(([n]) => n !== 0)
    .map(([n, label]) => `${n} ${label}`)
    .join(", ");
  return (
    <div className={p.pending > 0 ? "summary summary-pending" : "summary"} role="status">
      <p className="summary-count">
        {p.pending > 0 ? `${p.pending} of ${p.total} values need review` : `All ${p.total} values reviewed`}
      </p>
      {breakdown && <p className="summary-breakdown">{breakdown}</p>}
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

  if (version.stalled) {
    return (
      <div className="notice progress is-stalled" role="status">
        <span className="live-dot" aria-hidden="true" />
        <p>
          <strong>Version {version.number} has stalled</strong>
          <span>Its worker stopped mid-extraction. It is retried automatically once a worker is running</span>
        </p>
      </div>
    );
  }
  if (inProgress(version.status)) {
    const extracting = version.status === "extracting";
    return (
      <div className="notice progress" role="status">
        <span className={extracting ? "live-dot is-live" : "live-dot"} aria-hidden="true" />
        <p>
          <strong>
            Version {version.number} is {extracting ? "being extracted" : "queued for extraction"}
          </strong>
          <span>This page updates on its own</span>
        </p>
      </div>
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
  const [active, setActive] = useState<number | null>(null);
  if (!doc.values) return <p className="muted">No extracted values yet.</p>;
  const { text } = doc.values;
  const older = !readOnly && doc.values.versionNumber < doc.currentVersion.number;
  const activeItem = doc.values.items.find((i) => i.id === active);
  const activeRange = activeItem ? (quoteView(activeItem, text)?.range ?? null) : null;

  return (
    <section className={text === null ? undefined : "with-text"}>
      <div>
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
        <table className="values stack">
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
                  text={text}
                  active={row.item.id === active}
                  onSelect={(id) => setActive(id === active ? null : id)}
                  readOnly={readOnly}
                  onReviewed={onReviewed}
                />
              ) : (
                <tr key={row.fieldKey} className="row-pending row-gap">
                  <th scope="row">{humanize(row.fieldKey)}</th>
                  <td data-label="Value">
                    <span className="gap-label">No value</span>
                    <span className="gap-reason">Not returned by the extraction</span>
                  </td>
                  <td data-label="Evidence">
                    <span className="muted">No quote</span>
                  </td>
                  <td data-label="Review" />
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
      {text !== null && (
        <DocumentText versionNumber={doc.values.versionNumber} text={text} range={activeRange} activeId={active} />
      )}
    </section>
  );
}

function DocumentText(props: {
  versionNumber: number;
  text: string;
  range: { start: number; end: number } | null;
  activeId: number | null;
}) {
  const { versionNumber, text, range, activeId } = props;
  const box = useRef<HTMLPreElement>(null);
  const mark = useRef<HTMLElement>(null);
  const [before, match, after] = splitAt(text, range);

  // Scrolls the panel only: scrollIntoView would also scroll the page and move the row just clicked.
  // Keyed on the id, since polling rebuilds `range` every few seconds.
  useEffect(() => {
    if (!box.current || !mark.current) return;
    const b = box.current.getBoundingClientRect();
    const m = mark.current.getBoundingClientRect();
    box.current.scrollBy({ top: m.top + m.height / 2 - (b.top + b.height / 2) });
  }, [activeId]);

  return (
    <aside className="doc-text" aria-labelledby="doc-text-title">
      <h2 id="doc-text-title">Text of version {versionNumber}</h2>
      <p className="muted">Click a quote to highlight its passage here.</p>
      <pre ref={box} tabIndex={0}>
        {before}
        {match && <mark ref={mark}>{match}</mark>}
        {after}
      </pre>
    </aside>
  );
}

function ValueRow(props: {
  fieldKey: string;
  item: ValueItem;
  text: string | null;
  active: boolean;
  onSelect: (id: number) => void;
  readOnly: boolean;
  onReviewed: () => void;
}) {
  const { fieldKey, item, text, active, onSelect, readOnly, onReviewed } = props;
  const { state, gap } = displayState(item);
  const corrected = item.review?.action === "correct" ? item.review.correctedValue : null;
  const previous = previousShown(item);
  const quote = quoteView(item, text);
  const quoteClass = quote?.rejected ? "quote quote-rejected" : "quote";

  return (
    <tr className={`row-${state}${gap ? " row-gap" : ""}${active ? " row-active" : ""}`}>
      <th scope="row">{humanize(fieldKey)}</th>
      <td data-label="Value">
        {corrected !== null ? (
          <>
            <del className="struck">{gap ? "No value" : item.value}</del>{" "}
            <ins className="correction">{corrected}</ins>
          </>
        ) : gap ? (
          <span className="gap-label">No value</span>
        ) : (
          item.value
        )}
        {gap && <span className="gap-reason">{item.gapReason}</span>}
        {previous && (
          <p className="previous">
            v{previous.versionNumber}:{" "}
            {previous.review?.action === "correct" ? (
              <>
                <del className="struck">{previous.value ?? "No value"}</del>{" "}
                <ins className="correction">{previous.review.correctedValue}</ins>
              </>
            ) : (
              describeReview(previous.value, previous.review)
            )}
            {previous.review?.note && <span className="note">Note: {previous.review.note}</span>}
          </p>
        )}
      </td>
      <td data-label="Evidence">
        {quote?.rejected && <span className="quote-label">Rejected quote</span>}
        {!quote ? (
          <span className="muted">No quote</span>
        ) : quote.range ? (
          <button type="button" className={quoteClass} aria-pressed={active} onClick={() => onSelect(item.id)}>
            <span className="visually-hidden">
              {`Highlight the ${quote.rejected ? "rejected " : ""}${humanize(fieldKey)} quote in the document text: `}
            </span>
            {quote.quote}
          </button>
        ) : (
          <blockquote className={quoteClass}>{quote.quote}</blockquote>
        )}
        {quote?.notFound && <span className="gap-reason">Not found in the document</span>}
        {previous && previous.value !== null && previous.evidenceQuote && (
          <div className="previous">
            v{previous.versionNumber} quote
            <blockquote className="quote">{previous.evidenceQuote}</blockquote>
          </div>
        )}
      </td>
      <td data-label="Review">
        <span className={`state state-${state}`}>{stateLabel(item, readOnly)}</span>
        {item.review?.note && <span className="note">Note: {item.review.note}</span>}
        {!readOnly && (
          <ReviewActions
            item={item}
            label={humanize(fieldKey)}
            gap={gap}
            primary={state === "pending" || state === "changed"}
            onReviewed={onReviewed}
          />
        )}
      </td>
    </tr>
  );
}

function ReviewActions(props: {
  item: ValueItem;
  label: string;
  gap: boolean;
  primary: boolean;
  onReviewed: () => void;
}) {
  const { item, label, gap, primary, onReviewed } = props;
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
            className={primary ? "primary" : undefined}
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
    if (v.number === doc.values?.versionNumber) return <span className="muted">Showing</span>;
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
            <span>Version {v.number}</span>
            <StatusBadge version={v} />
            {link(v)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function UploadVersion({ documentId, onUploaded }: { documentId: string; onUploaded: () => void }) {
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);

  async function upload(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    const form = new FormData();
    form.append("file", file);
    setSending(true);
    setError(undefined);
    try {
      await uploadVersion(documentId, form);
      onUploaded();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
      input.value = "";
    }
  }

  return (
    <div className="version-upload">
      <label className={sending ? "button is-disabled" : "button"}>
        {sending ? "Uploading..." : "Upload new version"}
        <input
          className="visually-hidden"
          type="file"
          accept="application/pdf,.pdf"
          disabled={sending}
          onChange={(e) => void upload(e.currentTarget)}
        />
      </label>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

const RUN_LABEL: Record<RunOutcome, string> = {
  ok: "Saved",
  failed: "Failed",
  released: "Handed back",
  stale: "Discarded, claim lost",
};

function ExtractionLog({ versions }: { versions: Version[] }) {
  return (
    <section className="log">
      <details>
        <summary>Extraction log</summary>
        <p className="muted">Every extraction attempt, with the prompt sent to the model and its raw response.</p>
        {[...versions].reverse().map((v) => (
          <VersionRuns key={v.id} version={v} />
        ))}
      </details>
    </section>
  );
}

function VersionRuns({ version }: { version: Version }) {
  const [runs, setRuns] = useState<Run[]>();
  const [error, setError] = useState<string>();

  function toggle(open: boolean) {
    if (!open) return;
    setError(undefined);
    fetchRuns(version.id).then(setRuns, (e: unknown) => setError(errorMessage(e)));
  }

  return (
    <details className="log-version" onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>Version {version.number}</summary>
      {error && <p className="error-text">Could not load the log: {error}</p>}
      {runs?.length === 0 && <p className="muted">No attempts recorded yet.</p>}
      {runs?.map((run) => (
        <RunEntry key={run.id} run={run} />
      ))}
    </details>
  );
}

function RunEntry({ run }: { run: Run }) {
  const outcome = runOutcome(run.error);
  return (
    <div className="log-run">
      <p>
        <span className={`run-outcome run-${outcome}`}>{RUN_LABEL[outcome]}</span>
        <span className="muted">
          Attempt {run.attempt}, <time dateTime={run.createdAt}>{new Date(run.createdAt).toLocaleString()}</time>
        </span>
      </p>
      {outcome !== "ok" && run.error && <p className="note">{run.error}</p>}
      {run.prompt && (
        <details>
          <summary>Prompt</summary>
          <pre className="log-json">{prettyJson(run.prompt)}</pre>
        </details>
      )}
      {run.rawResponse && (
        <details>
          <summary>Raw response</summary>
          <pre className="log-json">{prettyJson(run.rawResponse)}</pre>
        </details>
      )}
    </div>
  );
}
