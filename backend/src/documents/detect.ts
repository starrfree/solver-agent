import { DocumentKind } from "../db/types";
import { HttpError } from "../util/errors";

/**
 * A file that cannot be accepted as a document: wrong type, too large,
 * unreadable. The message is written for the user who uploaded it and is
 * shown as is next to the file.
 */
export class DocumentRejection extends HttpError {
  constructor(message: string, status = 422) {
    super(status, "document_rejected", message);
    this.name = "DocumentRejection";
  }
}

export interface DetectedType {
  kind: DocumentKind;
  mimeType: string;
}

const TEXT_EXTENSIONS = new Set([
  // Prose and typesetting sources.
  "txt", "md", "markdown", "rst", "tex", "bib", "bbl", "sty", "cls", "log",
  // Code.
  "py", "sage", "m", "wl", "wls", "nb", "jl", "r", "gp", "mac", "mpl",
  "c", "h", "cc", "cpp", "hpp", "f", "f90", "rs", "go", "java", "js", "ts", "sh",
  // Configuration.
  "yaml", "yml", "toml", "xml",
]);

const DATA_MIME: Record<string, string> = {
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  npy: "application/octet-stream",
  npz: "application/octet-stream",
  dat: "application/octet-stream",
};

/** Extensions accepted, for the message of a refusal and for the file picker. */
export const ACCEPTED_EXTENSIONS: readonly string[] = [
  "pdf",
  "png",
  "jpg",
  "jpeg",
  ...Object.keys(DATA_MIME),
  ...TEXT_EXTENSIONS,
];

const startsWith = (data: Buffer, bytes: number[], offset = 0): boolean =>
  data.length >= offset + bytes.length && bytes.every((b, i) => data[offset + i] === b);

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];
const NPY_MAGIC = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]; // \x93NUMPY
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

/**
 * The name of an uploaded file as it is kept: its last path component,
 * without control characters.
 * @throws DocumentRejection when nothing usable is left, or the name is too long.
 */
export function cleanDocumentName(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (base === "" || base === "." || base === "..") {
    throw new DocumentRejection("The file has no name.", 400);
  }
  if (base.length > 200) {
    throw new DocumentRejection("The name of the file is longer than 200 characters.", 400);
  }
  return base;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Decides how a file is handled, from its extension, and checks that its
 * first bytes agree with it where the format has a signature.
 * @throws DocumentRejection for a type that is not accepted, or content that
 *   is not what the extension says.
 */
export function detectDocumentType(name: string, data: Buffer): DetectedType {
  const ext = extensionOf(name);
  const mismatch = (what: string) =>
    new DocumentRejection(`"${name}" is not ${what}, despite its extension.`);

  if (ext === "pdf") {
    // The signature may be preceded by a few bytes of junk.
    if (!data.subarray(0, 1024).includes("%PDF-")) throw mismatch("a PDF file");
    return { kind: "pdf", mimeType: "application/pdf" };
  }
  if (ext === "png") {
    if (!startsWith(data, PNG_MAGIC)) throw mismatch("a PNG image");
    return { kind: "image", mimeType: "image/png" };
  }
  if (ext === "jpg" || ext === "jpeg") {
    if (!startsWith(data, JPEG_MAGIC)) throw mismatch("a JPEG image");
    return { kind: "image", mimeType: "image/jpeg" };
  }
  if (ext === "npy") {
    if (!startsWith(data, NPY_MAGIC)) throw mismatch("a NumPy array file");
    return { kind: "data", mimeType: DATA_MIME.npy };
  }
  if (ext === "npz") {
    if (!startsWith(data, ZIP_MAGIC)) throw mismatch("a NumPy archive");
    return { kind: "data", mimeType: DATA_MIME.npz };
  }
  if (ext in DATA_MIME) {
    return { kind: "data", mimeType: DATA_MIME[ext] };
  }
  if (TEXT_EXTENSIONS.has(ext)) {
    return { kind: "text", mimeType: "text/plain; charset=utf-8" };
  }
  throw new DocumentRejection(
    ext === ""
      ? `"${name}" has no extension, so its type cannot be told.`
      : `Files of type .${ext} are not accepted. Accepted: PDF, PNG and JPEG images, text and code files (.txt, .md, .tex, .bib, .py, ...), and data files (.csv, .tsv, .json, .npy, .npz, .dat).`,
  );
}

/**
 * Width and height in pixels of a PNG or JPEG image, read from its header;
 * `null` when the header cannot be read.
 */
export function imageDimensions(data: Buffer): { width: number; height: number } | null {
  if (startsWith(data, PNG_MAGIC)) {
    // The IHDR chunk comes first: 8 bytes of signature, 4 of length, "IHDR".
    if (data.length < 24 || data.toString("latin1", 12, 16) !== "IHDR") return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (startsWith(data, JPEG_MAGIC)) {
    let offset = 2;
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) return null;
      const marker = data[offset + 1];
      // Padding, and markers that carry no length.
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = data.readUInt16BE(offset + 2);
      // Start-of-frame markers hold the size; C4, C8 and CC are other things.
      const isFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) {
        return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) };
      }
      if (length < 2) return null;
      offset += 2 + length;
    }
  }
  return null;
}
