import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIELDS, isDocumentType } from "./fields.js";

describe("FIELDS", () => {
  it("matches fixtures/expected-fields.json", () => {
    const expected: unknown = JSON.parse(
      readFileSync(new URL("../../../fixtures/expected-fields.json", import.meta.url), "utf8"),
    );
    expect(FIELDS).toEqual(expected);
  });
});

describe("isDocumentType", () => {
  it.each(["invoice", "lease", "market_report"])("accepts %s", (t) => {
    expect(isDocumentType(t)).toBe(true);
  });

  it.each(["Invoice", "toString", "", 1, null, undefined])("rejects %j", (t) => {
    expect(isDocumentType(t)).toBe(false);
  });
});
