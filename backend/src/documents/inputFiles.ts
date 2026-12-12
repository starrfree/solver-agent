import { InputDocumentRef, StoredDocument } from "../db/types";
import { isSafeInputFileName, type RunnerInputFile } from "../python/runner";
import { documentsRepo } from "../repositories/documentsRepo";
import { ToolError } from "../util/errors";
import { requireConversationDocument } from "./access";
import { formatBytes } from "./bytes";

/**
 * Attached files handed to computations. A data file (CSV, JSON, .npy, ...)
 * is never read into a model's context: a compute tool is given its id
 * (`inputDocumentIds`), the original bytes are placed in the sandbox, and the
 * ledger entry of the computation records which file, with its hash.
 */

/** Files placed in the sandbox for one computation, and what to tell the sub-agent about them. */
export interface SandboxInputs {
  files: RunnerInputFile[];
  /** Paragraph added to the sub-agent's task: the file names and how to open them. */
  note: string;
  /** What is recorded on the ledger entry. */
  refs: InputDocumentRef[];
}

/**
 * The name a document gets in the sandbox: its own name, with anything the
 * sandbox does not accept in a file name replaced by an underscore.
 */
export function sandboxFileName(name: string, taken: ReadonlySet<string>): string {
  let base = name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(-150);
  if (!/^[A-Za-z0-9_]/.test(base)) base = `_${base}`;
  if (!isSafeInputFileName(base)) base = "input";
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) {
    candidate = `${n}_${base}`;
  }
  return candidate;
}

function inputsNote(items: Array<{ doc: StoredDocument; fileName: string }>): string {
  return [
    "Input files. These attached files are available to your code, read-only, in the directory named by the environment variable SOLVER_INPUTS_DIR:",
    ...items.map(
      ({ doc, fileName }) =>
        `- ${fileName} (${formatBytes(doc.size)}) — the attached document "${doc.name}"`,
    ),
    'Open them as os.path.join(os.environ["SOLVER_INPUTS_DIR"], "<file name>"). They are present in every run_python call. Load them from there; do not retype their content, and write nothing to that directory.',
  ].join("\n");
}

/**
 * Loads the documents a compute tool was asked to give to its code.
 * @param documentIds the `inputDocumentIds` argument, as the model sent it.
 * @returns `null` when no document was asked for.
 * @throws ToolError, written for the model, when an id is not a data or text
 *   document of the conversation.
 */
export async function resolveInputDocuments(
  conversationId: string,
  documentIds: unknown,
): Promise<SandboxInputs | null> {
  if (documentIds === undefined || documentIds === null) return null;
  if (!Array.isArray(documentIds) || documentIds.some((id) => typeof id !== "string")) {
    throw new ToolError("invalid_input_documents", "inputDocumentIds must be a list of document ids.");
  }
  const ids = [...new Set(documentIds as string[])];
  if (ids.length === 0) return null;

  const docs: StoredDocument[] = [];
  for (const id of ids) {
    const doc = await requireConversationDocument(conversationId, id);
    if (doc.kind === "pdf" || doc.kind === "image") {
      throw new ToolError(
        "invalid_input_documents",
        `"${doc.name}" is ${doc.kind === "pdf" ? "a PDF" : "an image"}: only data and text files can be given to code. Read it with read_document / view_document_page and state what the computation needs in the task.`,
      );
    }
    docs.push(doc);
  }

  const taken = new Set<string>();
  const items: Array<{ doc: StoredDocument; fileName: string }> = [];
  const files: RunnerInputFile[] = [];
  for (const doc of docs) {
    const original = await documentsRepo.getOriginal(doc.sha256);
    if (!original) {
      throw new ToolError("not_stored", `The file of "${doc.name}" is not stored.`);
    }
    const fileName = sandboxFileName(doc.name, taken);
    taken.add(fileName);
    items.push({ doc, fileName });
    files.push({ name: fileName, data: original });
  }

  return {
    files,
    note: inputsNote(items),
    refs: items.map(({ doc, fileName }) => ({
      documentId: doc._id,
      fileName,
      sha256: doc.sha256,
      size: doc.size,
    })),
  };
}

/** Adds references to a list, keeping one per document. */
export function mergeInputDocumentRefs(
  into: InputDocumentRef[],
  added: readonly InputDocumentRef[],
): void {
  for (const ref of added) {
    if (!into.some((r) => r.documentId === ref.documentId)) into.push(ref);
  }
}
