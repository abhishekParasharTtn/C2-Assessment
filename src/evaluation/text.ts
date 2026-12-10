/** Text helpers shared by the scorers. Pure functions, no I/O. */

/**
 * Normal form used for every fact and leak comparison: lower case, thousands separators
 * removed ("90,000" -> "90000"), curly quotes and dashes flattened, whitespace collapsed.
 */
export function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Word tokens (letters and digits only) of a text, lower case. */
export function words(text: string): string[] {
  return normalise(text).match(/[a-z0-9]+/g) ?? [];
}

/** All runs of `size` consecutive words, joined with a space. */
export function shingles(text: string, size: number): Set<string> {
  const tokens = words(text);
  const result = new Set<string>();
  for (let i = 0; i + size <= tokens.length; i++) result.add(tokens.slice(i, i + size).join(' '));
  return result;
}

export function matchesAll(text: string, patterns: readonly RegExp[]): boolean {
  const normal = normalise(text);
  return patterns.every((pattern) => pattern.test(normal));
}

export function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  const normal = normalise(text);
  return patterns.some((pattern) => pattern.test(normal));
}
