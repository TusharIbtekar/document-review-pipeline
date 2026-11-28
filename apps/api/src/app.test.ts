import type { Db } from "@drp/db";
import { expect, test, vi } from "vitest";
import { buildApp } from "./app.js";
import { multipartBody } from "./test-helpers.js";

const pdf = { data: Buffer.from("%PDF-1.4 x"), filename: "a.pdf" };

function appWithoutStorage() {
  const enqueue = vi.fn();
  return { app: buildApp({ db: {} as Db, enqueue }), enqueue };
}

test("an unexpected error returns a generic 500 and never the SQL or its parameters", async () => {
  const failing = { execute: () => Promise.reject(new Error("Failed query: select secret from documents params: doc-1")) };
  const app = buildApp({ db: failing as unknown as Db, enqueue: vi.fn() });
  const res = await app.inject({ method: "GET", url: "/documents" });
  expect(res.statusCode).toBe(500);
  expect(res.body).not.toMatch(/select|params|secret/);
  expect(res.json()).toEqual({ error: "internal error; the details are in the API log" });
});

test("GET /health", async () => {
  const res = await appWithoutStorage().app.inject({ method: "GET", url: "/health" });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ ok: true });
});

test.each([
  ["an unknown type", { type: "receipt", file: pdf }, /type must be one of/],
  ["a missing type", { file: pdf }, /type must be one of/],
  ["a non-PDF file", { type: "invoice", file: { data: Buffer.from("hello"), filename: "a.pdf" } }, /PDF/],
  ["a missing file", { type: "invoice" }, /PDF/],
])("POST /documents with %s returns 400 and enqueues nothing", async (_, fields, message) => {
  const { app, enqueue } = appWithoutStorage();
  const res = await app.inject({ method: "POST", url: "/documents", ...(await multipartBody(fields)) });
  expect(res.statusCode).toBe(400);
  expect(res.json<{ error: string }>().error).toMatch(message);
  expect(enqueue).not.toHaveBeenCalled();
});
