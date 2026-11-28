import { describe, expect, it } from "vitest";
import type { FieldType } from "./fields.js";
import { normalizeValue, parseValue, valuesEqual } from "./values.js";

describe("normalizeValue", () => {
  it.each<[FieldType, string, string]>([
    ["string", "  MERIDIAN OFFICE SUPPLIES LLC \n", "MERIDIAN OFFICE SUPPLIES LLC"],
    ["string", "Dana Okafor", "Dana Okafor"],

    ["money", "$5,230.29", "5230.29"],
    ["money", "$1,985", "1985.00"],
    ["money", "2,350", "2350.00"],
    ["money", "$2,350.00", "2350.00"],
    ["money", " $ 3,525.00 ", "3525.00"],
    ["money", "USD 415.5", "415.50"],
    ["money", "1,234,567.8 EUR", "1234567.80"],
    ["money", "£75", "75.00"],
    ["money", "-$75.00", "-75.00"],
    ["money", "$0.99", "0.99"],

    ["percent", "4.2%", "4.2"],
    ["percent", "4.20", "4.2"],
    ["percent", "5.0%", "5"],
    ["percent", "0.5", "0.5"],
    ["percent", "3.8 %", "3.8"],
    ["percent", "03.80%", "3.8"],
    ["percent", "-1.50%", "-1.5"],
    ["percent", "0%", "0"],

    ["number", "24", "24"],
    ["number", "1,200", "1200"],
    ["number", "007", "7"],
    ["number", "12.50", "12.5"],
    ["number", "twenty-four (24)", "24"],
    ["number", "one thousand two hundred (1,200)", "1200"],

    ["date", "2025-09-14", "2025-09-14"],
    ["date", "March 1, 2025", "2025-03-01"],
    ["date", "march 1, 2025", "2025-03-01"],
    ["date", "Mar. 1, 2025", "2025-03-01"],
    ["date", "Sep 14, 2025", "2025-09-14"],
    ["date", "Sept. 14, 2025", "2025-09-14"],
    ["date", "February 28, 2027", "2027-02-28"],
    ["date", "1 March 2025", "2025-03-01"],
    ["date", "14 Sep 2025", "2025-09-14"],
    ["date", "2024-02-29", "2024-02-29"],
    ["date", "2000-02-29", "2000-02-29"],
  ])("%s %j -> %j", (type, raw, expected) => {
    expect(normalizeValue(type, raw)).toBe(expected);
  });

  it.each<[FieldType, string]>([
    ["money", "$5.999"],
    ["money", "5,23"],
    ["money", "€1.234,56"],
    ["money", "about $500"],
    ["money", "$"],
    ["percent", "four percent"],
    ["percent", "1,200%"],
    ["percent", ".5%"],
    ["number", "twenty-four"],
    ["number", "twelve (12) or twenty-four (24)"],
    ["number", "about twelve (12,00)"],
    ["number", "12,00"],
    ["date", "2025-02-30"],
    ["date", "2025-02-29"],
    ["date", "1900-02-29"],
    ["date", "2025-13-01"],
    ["date", "2025-04-31"],
    ["date", "2025-09-00"],
    ["date", "09/14/2025"],
    ["date", "2025-9-14"],
    ["date", "Smarch 1, 2025"],
    ["date", "Ma 1, 2025"],
    ["date", "June 31, 2025"],
    ["date", "Q3 2025"],
  ])("%s %j fails and stays as the trimmed raw value", (type, raw) => {
    expect(normalizeValue(type, `  ${raw}\n`)).toBe(raw);
  });
});

describe("valuesEqual", () => {
  it("compares strings case-insensitively", () => {
    expect(valuesEqual("string", "MERIDIAN OFFICE SUPPLIES LLC", "Meridian Office Supplies LLC")).toBe(true);
    expect(valuesEqual("string", "Meridian Office Supplies LLC", "Meridian Office Supply LLC")).toBe(false);
  });

  it("compares other types exactly", () => {
    expect(valuesEqual("money", "5230.29", "5230.29")).toBe(true);
    expect(valuesEqual("money", "5230.29", "5230.30")).toBe(false);
    expect(valuesEqual("date", "2025-10-14", "2025-11-13")).toBe(false);
    expect(valuesEqual("number", "Twenty-four", "twenty-four")).toBe(false);
  });
});

describe("parseValue", () => {
  it("returns the canonical form when the input parses for its type", () => {
    expect(parseValue("date", "October 14, 2025")).toBe("2025-10-14");
    expect(parseValue("money", "$5,230.29")).toBe("5230.29");
    expect(parseValue("percent", "4.2%")).toBe("4.2");
    expect(parseValue("number", "twenty-four (24)")).toBe("24");
    expect(parseValue("string", "  any text  ")).toBe("any text");
  });

  it("returns null when it doesn't, where normalizeValue keeps the trimmed text", () => {
    for (const [type, raw] of [
      ["date", "next Tuesday"],
      ["date", "2025-02-30"],
      ["money", "five grand"],
      ["percent", "about four"],
      ["number", "a few"],
    ] as const) {
      expect(parseValue(type, raw)).toBeNull();
      expect(normalizeValue(type, ` ${raw} `)).toBe(raw);
    }
  });
});
