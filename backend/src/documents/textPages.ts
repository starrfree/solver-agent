import { DocumentOutlineItem } from "../db/types";
import { DocumentRejection, extensionOf } from "./detect";

/**
 * Canonical form of a text file: the text itself, cut into numbered pages so
 * that it can be read and cited piece by piece like a PDF.
 */

/** Names the way text files are cut into pages. Changing the cut needs a new name. */
export const TEXT_EXTRACTOR = "utf8/pages-v1";

/** Target size of a page, in characters. */
export const TEXT_PAGE_CHARS = 4_000;

const MAX_OUTLINE_ITEMS = 200;
const MAX_TITLE_CHARS = 120;

/**
 * The text of a file, with Unix line ends and without a byte-order mark.
 * @throws DocumentRejection when the bytes are not UTF-8 text.
 */
export function decodeTextFile(name: string, data: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(data);
  } catch {
    throw new DocumentRejection(
      `"${name}" is not UTF-8 text. Convert it to UTF-8, or upload it as a PDF.`,
    );
  }
  if (text.includes("\u0000")) {
    throw new DocumentRejection(`"${name}" contains binary data, not text.`);
  }
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Cuts a text into pages of about `pageChars` characters. Cuts fall at line
 * ends; a single line longer than a page is cut where the page is full.
 * Joining the pages gives back the text exactly.
 */
export function splitIntoPages(text: string, pageChars = TEXT_PAGE_CHARS): string[] {
  const pages: string[] = [];
  let current = "";
  const flush = () => {
    if (current !== "") {
      pages.push(current);
      current = "";
    }
  };

  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline + 1;
    let line = text.slice(start, end);
    start = end;

    if (current.length + line.length > pageChars) flush();
    while (line.length > pageChars) {
      let cut = pageChars;
      // Not between the two halves of a character outside the basic plane.
      const code = line.charCodeAt(cut);
      if (code >= 0xdc00 && code <= 0xdfff) cut -= 1;
      pages.push(line.slice(0, cut));
      line = line.slice(cut);
    }
    current += line;
  }
  flush();
  return pages;
}

const TEX_LEVELS: Record<string, number> = {
  part: 1,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
};

/**
 * The headings of a Markdown or LaTeX source, with the page each is on. Other
 * text files have no headings that can be told from their text.
 */
export function extractTextOutline(name: string, pages: string[]): DocumentOutlineItem[] {
  const ext = extensionOf(name);
  const markdown = ext === "md" || ext === "markdown";
  const tex = ext === "tex";
  if (!markdown && !tex) return [];

  const outline: DocumentOutlineItem[] = [];
  let inFence = false;
  pages.forEach((text, index) => {
    for (const line of text.split("\n")) {
      if (outline.length >= MAX_OUTLINE_ITEMS) return;
      if (markdown) {
        if (/^\s*(```|~~~)/.test(line)) {
          inFence = !inFence;
          continue;
        }
        if (inFence) continue;
        const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
        if (m) {
          outline.push({
            title: m[2].slice(0, MAX_TITLE_CHARS),
            page: index + 1,
            level: m[1].length,
          });
        }
      } else {
        const m = /^\s*\\(part|chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\s*\{(.*)\}/.exec(
          line,
        );
        if (m) {
          outline.push({
            title: m[2].trim().slice(0, MAX_TITLE_CHARS),
            page: index + 1,
            level: TEX_LEVELS[m[1]],
          });
        }
      }
    }
  });
  return outline;
}
