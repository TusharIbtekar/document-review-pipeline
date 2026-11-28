import type { FieldType } from "./fields.js";

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

// Commas are only accepted in thousands positions, so "5,23" fails instead of becoming 523.
function splitDecimal(s: string, grouped: boolean): { sign: string; int: string; frac: string } | null {
  const m = (grouped ? /^(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?$/ : /^(-?)(\d+)(?:\.(\d+))?$/).exec(s);
  if (!m) return null;
  const [, sign = "", int = "", frac = ""] = m;
  return { sign, int: int.replaceAll(",", "").replace(/^0+(?=\d)/, ""), frac };
}

function canonicalDecimal(s: string, grouped: boolean): string | null {
  const d = splitDecimal(s, grouped);
  if (!d) return null;
  const frac = d.frac.replace(/0+$/, "");
  return `${d.sign}${d.int}${frac ? `.${frac}` : ""}`;
}

function canonicalMoney(s: string): string | null {
  const d = splitDecimal(s.replace(/[$€£\s]/g, "").replace(/^[A-Z]{3}|[A-Z]{3}$/g, ""), true);
  if (!d || d.frac.length > 2) return null;
  return `${d.sign}${d.int}.${d.frac.padEnd(2, "0")}`;
}

function monthNumber(name = ""): number {
  const n = name.toLowerCase();
  return n.length >= 3 ? MONTHS.findIndex((m) => m.startsWith(n)) + 1 : 0;
}

function daysInMonth(y: number, m: number): number {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

function parseDate(s: string): [number, number, number] | null {
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
  m = /^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(s);
  if (m) return [Number(m[3]), monthNumber(m[1]), Number(m[2])];
  m = /^(\d{1,2})\s+([a-z]+)\.?\s+(\d{4})$/i.exec(s);
  if (m) return [Number(m[3]), monthNumber(m[2]), Number(m[1])];
  return null;
}

function canonicalDate(s: string): string | null {
  const ymd = parseDate(s);
  if (!ymd) return null;
  const [y, m, d] = ymd;
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return [String(y).padStart(4, "0"), String(m).padStart(2, "0"), String(d).padStart(2, "0")].join("-");
}

// Legal documents write numbers as "twenty-four (24)"; take the digits when exactly one such group exists.
function numberInParentheses(s: string): string | null {
  const groups = [...s.matchAll(/\(\s*(-?[\d,]+(?:\.\d+)?)\s*\)/g)];
  return groups.length === 1 ? canonicalDecimal(groups[0]![1]!, true) : null;
}

export function parseValue(type: FieldType, raw: string): string | null {
  const s = raw.trim();
  switch (type) {
    case "string":
      return s;
    case "money":
      return canonicalMoney(s);
    case "percent":
      return canonicalDecimal(s.replace(/[%\s]/g, ""), false);
    case "number":
      return canonicalDecimal(s.replace(/\s/g, ""), true) ?? numberInParentheses(s);
    case "date":
      return canonicalDate(s);
  }
}

export function normalizeValue(type: FieldType, raw: string): string {
  return parseValue(type, raw) ?? raw.trim();
}

export function valuesEqual(type: FieldType, a: string, b: string): boolean {
  return type === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
