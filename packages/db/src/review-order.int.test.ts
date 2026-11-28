import { sql } from "drizzle-orm";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, type Db } from "./client.js";
import { createDocument, getDocument } from "./documents.js";
import { addReview, getProgress } from "./reviews.js";
import { prepareTestDatabase, resetTestDatabase } from "./testing.js";
import { claimVersion, completeVersion, createVersion, type ValueInput } from "./versions.js";

let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const pdf = Buffer.from("%PDF-1.4 test");
const text = "Invoice Number: INV-1";
const values: ValueInput[] = [
  { fieldKey: "invoice_number", value: "INV-1", evidenceQuote: "Invoice Number: INV-1", gapReason: null },
];

async function extract(versionId: number) {
  await completeVersion(db, (await claimVersion(db, versionId))!, { parsedText: text, values });
}

// Two concurrent reviews are written one after the other under the document lock, but created_at is each
// transaction's start time: the review saved last can carry the earlier timestamp. This stages that outcome.
test("the review saved last is the current one, even when its transaction started first", async () => {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await extract(versionId);
  const [value] = await db.execute<{ id: number }>(sql`select id from extracted_values where version_id = ${versionId}`);
  const valueId = Number(value!.id);

  await db.execute(sql`
    insert into reviews (value_id, action, origin, created_at)
    values (${valueId}, 'approve', 'reviewer', now())`);
  const [savedLast] = await db.execute<{ id: number }>(sql`
    insert into reviews (value_id, action, corrected_value, origin, created_at)
    values (${valueId}, 'correct', 'INV-2', 'reviewer', now() - interval '1 second')
    returning id`);

  const item = (await getDocument(db, documentId))!.values!.items[0]!;
  expect(item.review).toMatchObject({ id: Number(savedLast!.id), action: "correct", correctedValue: "INV-2" });
  expect(await getProgress(db, documentId)).toMatchObject({ approved: 0, corrected: 1, pending: 0 });

  const v2 = (await createVersion(db, documentId, pdf))!;
  await extract(v2.versionId);
  const carried = (await getDocument(db, documentId))!.values!.items[0]!;
  expect(carried.review).toMatchObject({ origin: "carried_over", action: "correct", correctedValue: "INV-2" });
  expect(carried.previous!.review).toMatchObject({ id: Number(savedLast!.id), action: "correct" });
  const [source] = await db.execute<{ source_review_id: number }>(sql`
    select source_review_id from reviews where id = ${carried.review!.id}`);
  expect(Number(source!.source_review_id)).toBe(Number(savedLast!.id));
});

async function waitForLockWaiters(n: number) {
  for (let i = 0; i < 250; i++) {
    const [row] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`);
    if (row!.n >= n) return;
    await sleep(20);
  }
  throw new Error(`fewer than ${n} sessions are waiting on a lock`);
}

// A third transaction holds the document lock while the review and v2's carry-over queue up behind it in a
// chosen order, so both interleavings run every time. The review reads its value before it waits for the lock.
async function raceReviewWithCarryOver(first: "review" | "carry-over") {
  const { documentId, versionId } = await createDocument(db, { type: "invoice", title: "t", pdf });
  await extract(versionId);
  const [value] = await db.execute<{ id: number }>(sql`select id from extracted_values where version_id = ${versionId}`);
  const v2 = (await createVersion(db, documentId, pdf))!;
  const claim = (await claimVersion(db, v2.versionId))!;

  let release!: () => void;
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => (locked = resolve));
  const held = new Promise<void>((resolve) => (release = resolve));
  const blocker = db.transaction(async (tx) => {
    await tx.execute(sql`select 1 from documents where id = ${documentId} for update`);
    locked();
    await held;
  });
  await lockTaken;

  const review = () => addReview(db, Number(value!.id), { action: "approve", note: null }, (_t, _f, raw) => ({ value: raw }));
  const carryOver = () => completeVersion(db, claim, { parsedText: text, values });
  let reviewed: ReturnType<typeof review>;
  let completed: ReturnType<typeof carryOver>;
  if (first === "review") {
    reviewed = review();
    await waitForLockWaiters(1);
    completed = carryOver();
  } else {
    completed = carryOver();
    await waitForLockWaiters(1);
    reviewed = review();
  }
  await waitForLockWaiters(2);
  release();
  await blocker;
  expect(await completed).toBe(true);
  return { reviewed: await reviewed, v2Item: (await getDocument(db, documentId))!.values!.items[0]! };
}

test("a review that wins the race with carry-over is carried onto the new version", async () => {
  const { reviewed, v2Item } = await raceReviewWithCarryOver("review");
  expect(reviewed).toMatchObject({ action: "approve", origin: "reviewer" });
  expect(v2Item.review).toMatchObject({ origin: "carried_over", action: "approve" });
  const [source] = await db.execute<{ source_review_id: number }>(sql`
    select source_review_id from reviews where id = ${v2Item.review!.id}`);
  expect(Number(source!.source_review_id)).toBe((reviewed as { id: number }).id);
});

test("a review that loses the race with carry-over is refused, not silently left on the old version", async () => {
  const { reviewed, v2Item } = await raceReviewWithCarryOver("carry-over");
  expect(reviewed).toBe("not_newest");
  expect(v2Item.review).toBeNull();
  const [count] = await db.execute<{ n: number }>(sql`select count(*)::int as n from reviews`);
  expect(count!.n).toBe(0);
});
