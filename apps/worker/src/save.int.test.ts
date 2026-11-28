import { completeVersion, connect, createDocument, createVersion, type Db, getDocument } from "@drp/db";
import { prepareTestDatabase, resetTestDatabase } from "@drp/db/testing";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { type Extraction, type Extractor, fakeExtractor } from "./extract.js";
import { processVersion } from "./process.js";

const pdf = Buffer.from("%PDF-1.4 test");
let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const runs = (versionId: number) =>
  db.$client<{ prompt: string | null; raw_response: string | null; error: string | null }[]>`
    select prompt, raw_response, error from extraction_runs where version_id = ${versionId} order by id`;

function counted(extract: Extractor) {
  const calls = { n: 0 };
  const wrapped: Extractor = (claim, signal) => {
    calls.n++;
    return extract(claim, signal);
  };
  return { calls, extract: wrapped };
}

test("a save that fails twice and then succeeds keeps the model's answer: one model call, extracted", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const model = counted(fakeExtractor(0));
  let saves = 0;
  const flaky: typeof completeVersion = (...args) =>
    ++saves <= 2 ? Promise.reject(new Error("connection terminated unexpectedly")) : completeVersion(...args);

  const outcome = await processVersion({ db, extract: model.extract, save: flaky, saveRetryMs: [5, 5] }, versionId);

  expect(outcome).toBe("extracted");
  expect(saves).toBe(3);
  expect(model.calls.n).toBe(1);
  expect((await getDocument(db, documentId))!.values!.items).toHaveLength(5);
  expect(await runs(versionId)).toEqual([{ prompt: null, raw_response: null, error: null }]);
});

test("a save that keeps failing ends failed with the database's reason, the run logged, the model called once", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const breaksConstraint: Extractor = () =>
    Promise.resolve<Extraction>({
      parsedText: "text",
      prompt: "the prompt",
      rawResponse: "the raw response",
      values: [{ fieldKey: "invoice_number", value: "INV-1", evidenceQuote: null, gapReason: null }],
    });
  const model = counted(breaksConstraint);

  const outcome = await processVersion({ db, extract: model.extract, saveRetryMs: [5, 5] }, versionId);

  expect(outcome).toBe("failed");
  expect(model.calls.n).toBe(1);
  const doc = (await getDocument(db, documentId))!;
  expect(doc.currentVersion.status).toBe("failed");
  expect(doc.currentVersion.lastError).toMatch(/^could not save the extraction: .*extracted_values_evidence_check/);
  expect(doc.currentVersion.lastError).not.toMatch(/insert into|params/i);
  expect(doc.values).toBeNull();
  expect(await runs(versionId)).toEqual([
    { prompt: "the prompt", raw_response: "the raw response", error: doc.currentVersion.lastError },
  ]);
});

const logDown = () => Promise.reject(new Error("connection terminated unexpectedly"));

test("a run log that can't be written doesn't stop an extraction error from failing the version", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const outcome = await processVersion(
    { db, extract: fakeExtractor(0, { fail: true }), record: logDown, saveRetryMs: [5, 5] },
    versionId,
  );
  expect(outcome).toBe("failed");
  expect((await getDocument(db, documentId))!.currentVersion).toMatchObject({
    status: "failed",
    lastError: "fake LLM failure (FAKE_LLM_FAIL=1)",
  });
});

test("a run log that can't be written after a save still counts as extracted and enqueues the next version", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  const next = (await createVersion(db, documentId, pdf))!.versionId;
  const enqueued: number[] = [];
  const outcome = await processVersion(
    { db, extract: fakeExtractor(0), record: logDown, enqueue: (id) => Promise.resolve(void enqueued.push(id)) },
    versionId,
  );
  expect(outcome).toBe("extracted");
  expect(enqueued).toEqual([next]);
});
