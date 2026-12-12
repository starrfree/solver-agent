/**
 * Checking the quotes of the Document Reader. A language model asked to quote
 * can produce a sentence that reads right and is not in the document. So the
 * Reader's quotes are not taken on trust: each is looked for, by this code,
 * in the stored text of the page it cites.
 */

export type QuoteCheck =
  /** The quote is on the cited page (or runs from it onto the next). */
  | "verified"
  /** The quote is not on the cited page. */
  | "not_found"
  /** No quote was given, e.g. for a passage seen only on a page image. */
  | "no_quote"
  /** The cited document or page does not exist. */
  | "no_such_page";

/**
 * A text as it is compared: compatibility forms unified (ligatures, full-width
 * characters) and every run of white space reduced to one space. Line breaks
 * and indentation therefore do not matter; every other character does.
 */
export function normalizeForQuote(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

/**
 * Whether `quote` is found, character for character apart from white space,
 * in `pageText`, or starting in it and continuing in `nextPageText`.
 */
export function checkQuote(quote: string, pageText: string, nextPageText = ""): QuoteCheck {
  const wanted = normalizeForQuote(quote);
  if (wanted === "") return "no_quote";
  const page = normalizeForQuote(pageText);
  if (page.includes(wanted)) return "verified";
  if (nextPageText !== "") {
    const next = normalizeForQuote(nextPageText);
    // A passage that runs over the page break: found in the two pages put
    // together, but in neither alone.
    if (!next.includes(wanted) && `${page} ${next}`.includes(wanted)) return "verified";
  }
  // Same comparison with all white space removed, for text whose spacing
  // the extraction made irregular ("x ^ 2", words split at line ends).
  const tight = (s: string) => s.replace(/ /g, "");
  if (tight(page).includes(tight(wanted))) return "verified";
  return "not_found";
}
