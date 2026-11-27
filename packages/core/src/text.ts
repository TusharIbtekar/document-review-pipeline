export function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function evidenceAppears(quote: string, text: string): boolean {
  const q = normalizeWhitespace(quote);
  return q !== "" && normalizeWhitespace(text).includes(q);
}
