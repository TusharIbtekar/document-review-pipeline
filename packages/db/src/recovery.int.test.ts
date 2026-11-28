import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { connect, type Db } from "./client.js";
import { createDocument } from "./documents.js";
import { prepareTestDatabase, resetTestDatabase } from "./testing.js";
import {
  type Claim,
  claimVersion,
  extendLease,
  failVersion,
  LEASE_SECONDS,
  releaseVersion,
  retryVersion,
  sweepStranded,
} from "./versions.js";

let db: Db;

beforeAll(async () => {
  db = connect(await prepareTestDatabase());
});
beforeEach(() => resetTestDatabase(db));
afterAll(() => db.$client.end());

const pdf = Buffer.from("%PDF-1.4 test");
const newVersion = () => createDocument(db, { type: "invoice", title: "t", pdf });

async function row(id: number) {
  const [r] = await db.execute<{
    status: string;
    attempts: number;
    last_error: string | null;
    lease_left: number | null;
  }>(sql`
    select status, attempts, last_error,
           extract(epoch from lease_expires_at - now())::float8 as lease_left
    from document_versions where id = ${id}`);
  return r!;
}

const expireLease = (id: number) =>
  db.execute(sql`update document_versions set lease_expires_at = now() - interval '1 second' where id = ${id}`);

const otherToken = (claim: Claim): Claim => ({
  ...claim,
  token: "00000000-0000-0000-0000-000000000000",
});

test("the heartbeat extends the lease only while the token matches", async () => {
  const { versionId } = await newVersion();
  const claim = (await claimVersion(db, versionId))!;
  await db.execute(sql`update document_versions set lease_expires_at = now() + interval '5 seconds' where id = ${versionId}`);

  expect(await extendLease(db, claim)).toBe(true);
  expect((await row(versionId)).lease_left).toBeGreaterThan(LEASE_SECONDS - 10);
  expect(await extendLease(db, otherToken(claim))).toBe(false);
});

test("a stale worker can't mark a version failed after another worker reclaimed it", async () => {
  const { versionId } = await newVersion();
  const first = (await claimVersion(db, versionId))!;
  await expireLease(versionId);
  const second = (await claimVersion(db, versionId))!;
  expect(second.attempt).toBe(2);

  expect(await failVersion(db, first, "boom")).toBe(false);
  expect(await row(versionId)).toMatchObject({ status: "extracting", last_error: null });
  expect(await failVersion(db, second, "boom")).toBe(true);
  expect(await row(versionId)).toMatchObject({ status: "failed", last_error: "boom" });
});

test("an expired lease is not reclaimed after 3 attempts; the sweep marks it failed instead", async () => {
  const { versionId } = await newVersion();
  for (let i = 0; i < 3; i++) {
    expect(await claimVersion(db, versionId)).not.toBeNull();
    await expireLease(versionId);
  }
  expect(await claimVersion(db, versionId)).toBeNull();

  const { failed, stranded } = await sweepStranded(db);
  expect(failed).toEqual([versionId]);
  expect(stranded).toEqual([]);
  const r = await row(versionId);
  expect(r.status).toBe("failed");
  expect(r.last_error).toMatch(/3 attempts/);
});

test("the sweep finds queued versions and extracting ones with an expired lease, nothing else", async () => {
  const queued = (await newVersion()).versionId;
  const expired = (await newVersion()).versionId;
  const live = (await newVersion()).versionId;
  const done = (await newVersion()).versionId;
  await claimVersion(db, expired);
  await expireLease(expired);
  await claimVersion(db, live);
  await db.execute(sql`update document_versions set status = 'extracted' where id = ${done}`);

  expect(await sweepStranded(db)).toEqual({
    failed: [],
    stranded: [
      { id: queued, attempts: 0, expired: false },
      { id: expired, attempts: 1, expired: true },
    ],
  });
});

test("the sweep skips a queued version blocked behind an earlier one of the same document", async () => {
  const { documentId, versionId: v1 } = await newVersion();
  await claimVersion(db, v1);
  await db.execute(sql`
    insert into document_versions (document_id, version_number, pdf_bytes) values (${documentId}, 2, ${pdf})`);

  expect((await sweepStranded(db)).stranded).toEqual([]);
  await expireLease(v1);
  expect((await sweepStranded(db)).stranded).toEqual([{ id: v1, attempts: 1, expired: true }]);
});

test("retry: only a failed version that is the newest of its document, and it resets attempts", async () => {
  const { documentId, versionId } = await newVersion();
  expect(await retryVersion(db, versionId)).toBe("not_failed");
  expect(await retryVersion(db, 999999)).toBe("not_found");

  const claim = (await claimVersion(db, versionId))!;
  await failVersion(db, claim, "boom");
  expect(await retryVersion(db, versionId)).toBe("queued");
  expect(await row(versionId)).toMatchObject({ status: "queued", attempts: 0, last_error: null });

  await failVersion(db, (await claimVersion(db, versionId))!, "boom again");
  await db.execute(sql`
    insert into document_versions (document_id, version_number, pdf_bytes)
    values (${documentId}, 2, ${pdf})`);
  expect(await retryVersion(db, versionId)).toBe("not_newest");
});

test("a release hands the version back as queued, fenced on the token, refunding the attempt", async () => {
  const { versionId } = await newVersion();
  const claim = (await claimVersion(db, versionId))!;
  expect(await row(versionId)).toMatchObject({ status: "extracting", attempts: 1 });

  expect(await releaseVersion(db, otherToken(claim))).toBe(false);
  expect(await row(versionId)).toMatchObject({ status: "extracting", attempts: 1 });

  expect(await releaseVersion(db, claim)).toBe(true);
  expect(await row(versionId)).toMatchObject({ status: "queued", attempts: 0, lease_left: null });
  expect(await releaseVersion(db, claim)).toBe(false);

  const again = (await claimVersion(db, versionId))!;
  expect(again.attempt).toBe(1);
});
