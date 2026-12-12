/**
 * Keyword search over the pages of the attached documents, for the Document
 * Reader. Pages are ranked with BM25, the standard formula that scores a
 * page by the query words it contains, giving more weight to words that are
 * rare across the pages and less to long pages.
 *
 * Nothing here is learned or random: the same pages and the same query always
 * give the same hits in the same order, which is what lets a search be
 * recorded on the ledger and checked later.
 */

/** A page offered to the search. */
export interface SearchablePage {
  documentId: string;
  documentName: string;
  page: number;
  text: string;
}

export interface SearchHit {
  documentId: string;
  documentName: string;
  page: number;
  /** BM25 score, rounded to 3 decimals. Only comparable within one search. */
  score: number;
  /** A passage of the page around the rarest query word found on it. */
  snippet: string;
}

// The usual BM25 constants: how fast repeated words stop adding to the
// score, and how strongly long pages are penalised.
const K1 = 1.2;
const B = 0.75;

export const DEFAULT_SEARCH_LIMIT = 8;
const SNIPPET_CHARS = 360;

/**
 * The words of a text: runs of letters and digits, lower-cased, with
 * compatibility forms unified (so that the ligature "ﬁ" matches "fi").
 */
export function tokenize(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function snippetAround(text: string, terms: readonly string[]): string {
  // Position of the first occurrence of the first term found, the terms
  // being given rarest first.
  const lower = text.toLowerCase();
  let at = -1;
  for (const term of terms) {
    at = lower.indexOf(term);
    if (at !== -1) break;
  }
  if (at === -1) at = 0;
  const start = Math.max(0, at - Math.floor(SNIPPET_CHARS / 3));
  const end = Math.min(text.length, start + SNIPPET_CHARS);
  const body = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "… " : ""}${body}${end < text.length ? " …" : ""}`;
}

/**
 * The pages that best match `query`, best first. Pages that share no word
 * with the query are never returned. Pages with equal scores keep the order
 * in which they were given.
 */
export function searchPages(
  pages: readonly SearchablePage[],
  query: string,
  limit = DEFAULT_SEARCH_LIMIT,
): SearchHit[] {
  const queryTerms = [...new Set(tokenize(query))];
  if (queryTerms.length === 0 || pages.length === 0) return [];

  const counts: Array<Map<string, number>> = [];
  const lengths: number[] = [];
  const pagesWithTerm = new Map<string, number>(queryTerms.map((t) => [t, 0]));
  for (const page of pages) {
    const tokens = tokenize(page.text);
    lengths.push(tokens.length);
    const tf = new Map<string, number>();
    for (const token of tokens) {
      if (pagesWithTerm.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    for (const term of tf.keys()) pagesWithTerm.set(term, (pagesWithTerm.get(term) ?? 0) + 1);
    counts.push(tf);
  }
  const averageLength = lengths.reduce((a, b) => a + b, 0) / pages.length || 1;

  // Weight of a term: higher when few pages contain it.
  const weight = new Map<string, number>();
  for (const term of queryTerms) {
    const n = pagesWithTerm.get(term) ?? 0;
    weight.set(term, Math.log(1 + (pages.length - n + 0.5) / (n + 0.5)));
  }
  const rarestFirst = [...queryTerms].sort((a, b) => (weight.get(b) ?? 0) - (weight.get(a) ?? 0));

  const scored: Array<{ index: number; score: number }> = [];
  pages.forEach((_, index) => {
    const tf = counts[index];
    if (tf.size === 0) return;
    let score = 0;
    for (const [term, n] of tf) {
      const norm = n + K1 * (1 - B + (B * lengths[index]) / averageLength);
      score += (weight.get(term) ?? 0) * ((n * (K1 + 1)) / norm);
    }
    scored.push({ index, score });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  return scored.slice(0, limit).map(({ index, score }) => {
    const page = pages[index];
    const found = rarestFirst.filter((t) => counts[index].has(t));
    return {
      documentId: page.documentId,
      documentName: page.documentName,
      page: page.page,
      score: Math.round(score * 1000) / 1000,
      snippet: snippetAround(page.text.normalize("NFKC"), found),
    };
  });
}
