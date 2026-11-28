export function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function evidenceAppears(quote: string, text: string): boolean {
  const q = normalizeWhitespace(quote);
  return q !== "" && normalizeWhitespace(text).includes(q);
}

// Same match as evidenceAppears, with offsets into the original text.
export function locateQuote(text: string, quote: string): { start: number; end: number } | null {
  const q = normalizeWhitespace(quote);
  if (q === "") return null;
  let collapsed = "";
  const origin: number[] = [];
  for (const { 0: s, index } of text.matchAll(/\s+|\S/g)) {
    collapsed += /\s/.test(s) ? " " : s;
    origin.push(index);
  }
  const at = collapsed.indexOf(q);
  return at === -1 ? null : { start: origin[at]!, end: origin[at + q.length - 1]! + 1 };
}

// Case-insensitive, unlike evidenceAppears: the model may re-case a value it copied from an upper-case heading.
export function valueInQuote(value: string, quote: string): boolean {
  const v = normalizeWhitespace(value).toLowerCase();
  return v !== "" && normalizeWhitespace(quote).toLowerCase().includes(v);
}
