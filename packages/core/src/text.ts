export function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function evidenceAppears(quote: string, text: string): boolean {
  const q = normalizeWhitespace(quote);
  return q !== "" && normalizeWhitespace(text).includes(q);
}

// Case-insensitive, unlike evidenceAppears: the model may re-case a value it copied from an upper-case heading.
export function valueInQuote(value: string, quote: string): boolean {
  const v = normalizeWhitespace(value).toLowerCase();
  return v !== "" && normalizeWhitespace(quote).toLowerCase().includes(v);
}
