/**
 * Load everything an export needs from MongoDB and shape it into the
 * renderer-independent `ExportDocument`, plus the binaries (artifacts, code,
 * attached documents) that go into the bundle next to the rendered documents.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  Conversation,
  ConversationMessage,
  GeneratedFileWithData,
  Ledger,
  LedgerEntry,
  LedgerEntryTool,
  LedgerEntryType,
  StoredDocument,
  UsageAgentRole,
} from "../db/types";
import { DEFAULT_REASONING_SPEED } from "../db/types";
import { conversationRepo } from "../repositories/conversationRepo";
import { documentsRepo } from "../repositories/documentsRepo";
import { filesRepo } from "../repositories/filesRepo";
import { ledgerRepo } from "../repositories/ledgerRepo";
import { forEachLimited } from "../storage";
import { usageRepo, type UsageBreakdownRow } from "../repositories/usageRepo";
import { isComputationType, isRasterImage, TOOL_TO_ROLE } from "./labels";
import { collectSystemPrompts, combinedPromptHash } from "./systemPromptCatalog";
import type {
  ExportAttachedDocument,
  ExportBinary,
  ExportBundle,
  ExportComputation,
  ExportDocument,
  ExportDocumentFinding,
  ExportDocumentRef,
  ExportEntry,
  ExportFile,
  ExportHeader,
  ExportMessage,
  ExportModelRow,
  ExportPrompt,
  ExportVerification,
  ExportVerificationIssue,
} from "./types";

const ENABLED_TOOL_LABELS: Record<string, string> = {
  cyAnalyst: "Calabi-Yau Analyst",
  referenceSeeker: "Reference Seeker",
};

const CODE_EXTENSION: Partial<Record<LedgerEntryTool, string>> = {
  symbolic: "py",
  numerical: "py",
  cy_analyst: "py",
};

/** Keys of `content.details` that the typed sections already present. */
const KNOWN_DETAIL_KEYS = new Set([
  "body",
  "task",
  "result",
  "error",
  "status",
  "method",
  "counterExample",
  "focus",
  "targetEntryId",
  "issues",
  "candidateAnswer",
]);

/** Keys of `content.details` presented by the document sections, per entry type. */
const DOCUMENT_DETAIL_KEYS: Partial<Record<LedgerEntryType, readonly string[]>> = {
  document_read: [
    "documentId",
    "documentName",
    "kind",
    "fromPage",
    "toPage",
    "purpose",
    "unfinished",
    "documentIds",
  ],
  document_lookup: ["findings", "found"],
  problem_followup: ["documentIds"],
};

const IMAGE_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
};

function readPackageVersion(): string {
  try {
    const raw = readFileSync(join(__dirname, "..", "..", "package.json"), "utf-8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

const SOLVER_AGENT_VERSION = readPackageVersion();

function iso(d: Date | string | undefined): string {
  if (!d) return "";
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

function asString(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v, null, 2);
}

/**
 * Keep file names safe to place in a zip and to reference from LaTeX (no
 * traversal, no separators, no spaces or shell/TeX-special characters).
 */
export function safeFileName(name: string, fallback = "file"): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[^\w.\-]/g, "_").replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function slugTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "conversation"
  );
}

function modelsByRole(rows: UsageBreakdownRow[]): Map<UsageAgentRole, string[]> {
  const map = new Map<UsageAgentRole, string[]>();
  for (const row of rows) {
    const list = map.get(row.role) ?? [];
    if (!list.includes(row.model)) list.push(row.model);
    map.set(row.role, list);
  }
  return map;
}

function buildHeader(
  conversation: Conversation,
  ledger: Ledger,
  usage: UsageBreakdownRow[],
  promptsSha256: string,
  exportedAt: Date,
): ExportHeader {
  const enabledTools = Object.entries(conversation.additionalTools ?? {})
    .filter(([, on]) => on === true)
    .map(([key]) => ENABLED_TOOL_LABELS[key] ?? key);

  const models: ExportModelRow[] = usage
    .map((r) => ({ role: r.role, model: r.model, calls: r.calls }))
    .sort((a, b) => a.role.localeCompare(b.role) || a.model.localeCompare(b.model));

  return {
    title: conversation.title,
    conversationId: conversation._id,
    ledgerId: ledger._id,
    exportedAt: exportedAt.toISOString(),
    createdAt: iso(conversation.createdAt),
    ledgerStatus: ledger.status,
    reasoningSpeed: conversation.reasoningSpeed ?? DEFAULT_REASONING_SPEED,
    enabledTools,
    models,
    promptsSha256,
    solverAgentVersion: SOLVER_AGENT_VERSION,
  };
}

/** Names the attached documents: by id, for the mentions of them in entries and messages. */
interface DocumentIndex {
  ref(id: string): ExportDocumentRef;
  refs(ids: readonly string[] | undefined): ExportDocumentRef[] | undefined;
  /** Bundle path of the image of a page that a model was given, if it is in the bundle. */
  imagePath(documentId: string, page: number | undefined): string | undefined;
  /** The documents that came with the problem itself. */
  initial: ExportDocumentRef[];
}

/**
 * The stored content of one attached document. `pageImages` may hold more
 * pages than this conversation's models were given (the images are stored
 * once per file content); only those recorded by its entries are exported.
 */
export interface ExportDocumentRecord {
  document: StoredDocument;
  /** The file as uploaded; absent if it is no longer in storage. */
  original?: Buffer;
  /** Canonical text, page by page. Empty for images and data files. */
  pages: string[];
  pageImages: { page: number; mimeType: string; sha256: string; data: Buffer }[];
}

/** The pages one recorded access covers. */
function accessPages(access: {
  kind: string;
  fromPage?: number;
  toPage?: number;
  pages?: number[];
}): number[] {
  if (access.kind === "search") return access.pages ?? [];
  if (access.fromPage === undefined) return [];
  const pages: number[] = [];
  for (let p = access.fromPage; p <= (access.toPage ?? access.fromPage); p++) pages.push(p);
  return pages;
}

/**
 * The Documents section of the export: every attached document with its
 * hashes, what converted it, where its files are in the bundle, and which of
 * its pages the ledger entries record as given to a model.
 */
function buildDocuments(
  records: ExportDocumentRecord[],
  entries: LedgerEntry[],
  binaries: ExportBinary[],
): { documents: ExportAttachedDocument[]; index: DocumentIndex } {
  const full = new Map<string, Set<number>>();
  const excerpt = new Map<string, Set<number>>();
  const viewed = new Map<string, Set<number>>();
  const mountedBy = new Map<string, string[]>();
  const add = (map: Map<string, Set<number>>, id: string, page: number) => {
    const set = map.get(id) ?? new Set<number>();
    set.add(page);
    map.set(id, set);
  };
  for (const entry of entries) {
    for (const access of entry.artifacts?.documentAccesses ?? []) {
      for (const page of accessPages(access)) {
        add(access.kind === "search" ? excerpt : full, access.documentId, page);
        if (access.kind === "page_image") add(viewed, access.documentId, page);
      }
    }
    for (const ref of entry.artifacts?.inputDocuments ?? []) {
      const list = mountedBy.get(ref.documentId) ?? [];
      if (!list.includes(entry._id)) list.push(entry._id);
      mountedBy.set(ref.documentId, list);
    }
  }

  const imagePaths = new Map<string, string>();
  const names = new Map<string, string>();
  const documents = records.map((record): ExportAttachedDocument => {
    const doc = record.document;
    names.set(doc._id, doc.name);
    const dir = `documents/${doc._id}`;

    let originalPath: string | undefined;
    if (record.original) {
      originalPath = `${dir}/original/${safeFileName(doc.name, "document")}`;
      binaries.push({ path: originalPath, data: record.original });
    }

    let pagesPath: string | undefined;
    if (record.pages.length > 0) {
      pagesPath = `${dir}/pages.json`;
      const pagesJson = {
        documentId: doc._id,
        name: doc.name,
        sha256: doc.sha256,
        extractor: doc.extractor,
        note:
          "The text of each page as it is stored and given to the models. The contentSha256 " +
          "of a text access is the SHA-256 of the texts of its pages, in order, each followed " +
          "by a form feed (U+000C), encoded as UTF-8.",
        pages: record.pages.map((text, i) => ({ page: i + 1, text })),
      };
      binaries.push({ path: pagesPath, data: Buffer.from(JSON.stringify(pagesJson, null, 2), "utf8") });
    }

    const wanted = viewed.get(doc._id) ?? new Set<number>();
    const pageImages = record.pageImages
      .filter((image) => wanted.has(image.page))
      .sort((a, b) => a.page - b.page)
      .map((image) => {
        const ext = IMAGE_EXTENSION[image.mimeType] ?? "bin";
        const path = `${dir}/page-${String(image.page).padStart(4, "0")}.${ext}`;
        binaries.push({ path, data: image.data });
        imagePaths.set(`${doc._id}:${image.page}`, path);
        return { page: image.page, path, mimeType: image.mimeType, sha256: image.sha256 };
      });

    const fullPages = [...(full.get(doc._id) ?? [])].sort((a, b) => a - b);
    const fullSet = new Set(fullPages);
    return {
      id: doc._id,
      name: doc.name,
      kind: doc.kind,
      mimeType: doc.mimeType,
      size: doc.size,
      sha256: doc.sha256,
      pageCount: doc.pageCount,
      textChars: doc.textChars,
      hasTextLayer: doc.hasTextLayer,
      extractor: doc.extractor,
      attachedAt: iso(doc.attachedAt ?? doc.createdAt),
      ...(doc.attachedEntryId ? { attachedEntryId: doc.attachedEntryId } : {}),
      ...(originalPath ? { originalPath } : {}),
      ...(pagesPath ? { pagesPath } : {}),
      pageImages,
      fullPages,
      excerptPages: [...(excerpt.get(doc._id) ?? [])]
        .filter((page) => !fullSet.has(page))
        .sort((a, b) => a - b),
      mountedBy: mountedBy.get(doc._id) ?? [],
    };
  });

  const ref = (id: string): ExportDocumentRef => ({ id, name: names.get(id) ?? id });
  const index: DocumentIndex = {
    ref,
    refs: (ids) => (ids && ids.length > 0 ? ids.map(ref) : undefined),
    imagePath: (documentId, page) =>
      page === undefined ? undefined : imagePaths.get(`${documentId}:${page}`),
    initial: records
      .filter((record) => record.document.attachedEntryId === undefined)
      .map((record) => ref(record.document._id)),
  };
  return { documents, index };
}

function buildPrompts(
  ledger: Ledger,
  messages: ConversationMessage[],
  documents: DocumentIndex,
): ExportPrompt[] {
  const userMessages = messages
    .filter((m) => m.role === "user")
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  // The first user message is the problem statement; the ledger keeps its own
  // copy, which is authoritative if the message list is empty (e.g. forks).
  if (userMessages.length === 0) {
    return [
      {
        index: 0,
        createdAt: iso(ledger.createdAt),
        content: ledger.problemStatement,
        ...(documents.initial.length > 0 ? { documents: documents.initial } : {}),
      },
    ];
  }
  return userMessages.map((m, index) => {
    const attached = documents.refs(m.documentIds);
    return {
      index,
      createdAt: iso(m.createdAt),
      content: m.content,
      ...(attached ? { documents: attached } : {}),
    };
  });
}

function buildMessages(messages: ConversationMessage[], documents: DocumentIndex): ExportMessage[] {
  return messages
    .filter((m): m is ConversationMessage & { role: "user" | "assistant" } =>
      m.role === "user" || m.role === "assistant",
    )
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
    .map((m) => {
      const attached = documents.refs(m.documentIds);
      return {
        id: m._id,
        role: m.role,
        createdAt: iso(m.createdAt),
        content: m.content,
        relatedEntries: [...(m.relatedEntries ?? [])],
        ...(attached ? { documents: attached } : {}),
      };
    });
}

function buildFindings(raw: unknown, documents: DocumentIndex): ExportDocumentFinding[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
    .map((f) => {
      const documentId = asString(f.documentId) ?? "";
      return {
        documentId,
        documentName: documents.ref(documentId).name,
        page: typeof f.page === "number" ? f.page : 0,
        quote: asString(f.quote) ?? "",
        comment: asString(f.comment) ?? "",
        quoteCheck: asString(f.quoteCheck) ?? "",
        verified: f.verified === true,
      };
    });
}

/** The fields of an entry that say what its agent was given from the documents. */
function buildDocumentFields(entry: LedgerEntry, documents: DocumentIndex): Partial<ExportEntry> {
  const details = entry.content.details ?? {};
  const out: Partial<ExportEntry> = {};

  const accesses = entry.artifacts?.documentAccesses ?? [];
  if (accesses.length > 0) {
    out.documentAccesses = accesses.map((access) => {
      const imagePath =
        access.kind === "page_image"
          ? documents.imagePath(access.documentId, access.fromPage)
          : undefined;
      return {
        documentId: access.documentId,
        documentName: documents.ref(access.documentId).name,
        kind: access.kind,
        ...(access.fromPage !== undefined ? { fromPage: access.fromPage } : {}),
        ...(access.toPage !== undefined ? { toPage: access.toPage } : {}),
        ...(access.query !== undefined ? { query: access.query } : {}),
        ...(access.pages ? { pages: [...access.pages] } : {}),
        contentSha256: access.contentSha256,
        agent: access.agent,
        ...(imagePath ? { imagePath } : {}),
      };
    });
  }

  const inputs = entry.artifacts?.inputDocuments ?? [];
  if (inputs.length > 0) {
    out.inputDocuments = inputs.map((input) => ({
      documentId: input.documentId,
      documentName: documents.ref(input.documentId).name,
      fileName: input.fileName,
      sha256: input.sha256,
      size: input.size,
    }));
  }

  if (entry.type === "document_lookup") {
    out.documentFindings = buildFindings(details.findings, documents);
    if (typeof details.found === "boolean") out.documentFound = details.found;
  }
  if (entry.type === "document_read") {
    const purpose = asString(details.purpose);
    if (purpose) out.documentPurpose = purpose;
    if (details.unfinished === true) out.documentReadUnfinished = true;
  }
  if (entry.type === "problem_followup" && Array.isArray(details.documentIds)) {
    const attached = documents.refs(
      details.documentIds.filter((id): id is string => typeof id === "string"),
    );
    if (attached) out.attachedDocuments = attached;
  }
  return out;
}

function buildComputation(
  entry: LedgerEntry,
  files: GeneratedFileWithData[],
  binaries: ExportBinary[],
): ExportComputation {
  const details = entry.content.details ?? {};
  const artifacts = entry.artifacts ?? {};
  const exportFiles: ExportFile[] = [];
  const usedNames = new Set<string>();

  const persisted = new Map(files.map((f) => [f._id, f]));
  for (const ref of artifacts.files ?? []) {
    let name = safeFileName(ref.name);
    let n = 1;
    while (usedNames.has(name)) {
      const dot = name.lastIndexOf(".");
      name = dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
      n += 1;
    }
    usedNames.add(name);

    const file = ref.fileId ? persisted.get(ref.fileId) : undefined;
    const skipped = ref.skipped === true || !file;
    const path = skipped ? undefined : `artifacts/${entry._id}/${name}`;
    if (file && path) binaries.push({ path, data: file.data });
    exportFiles.push({
      ...(file ? { fileId: file._id } : {}),
      name: ref.name,
      path: path ?? "",
      mimeType: ref.mimeType,
      size: ref.size,
      isImage: !skipped && isRasterImage(ref.mimeType),
      skipped,
      ...(ref.reason ? { reason: ref.reason } : skipped && !file ? { reason: "file not found in storage" } : {}),
    });
  }

  let codePath: string | undefined;
  if (artifacts.code) {
    const ext = CODE_EXTENSION[entry.tool] ?? "txt";
    codePath = `code/${entry._id}.${ext}`;
    binaries.push({ path: codePath, data: Buffer.from(artifacts.code, "utf8") });
  }

  return {
    ...(asString(details.task) !== undefined ? { task: asString(details.task) } : {}),
    ...(asString(details.status) !== undefined ? { status: asString(details.status) } : {}),
    ...(asString(details.result) !== undefined ? { result: asString(details.result) } : {}),
    ...(asString(details.error) !== undefined ? { error: asString(details.error) } : {}),
    ...(artifacts.code ? { code: artifacts.code } : {}),
    ...(codePath ? { codePath } : {}),
    ...(artifacts.stdout ? { stdout: artifacts.stdout } : {}),
    ...(artifacts.stderr ? { stderr: artifacts.stderr } : {}),
    ...(artifacts.durationMs !== undefined ? { durationMs: artifacts.durationMs } : {}),
    files: exportFiles,
  };
}

function buildVerification(entry: LedgerEntry): ExportVerification {
  const details = entry.content.details ?? {};
  const issuesRaw = Array.isArray(details.issues) ? details.issues : undefined;
  const issues: ExportVerificationIssue[] | undefined = issuesRaw
    ?.filter((i): i is Record<string, unknown> => typeof i === "object" && i !== null)
    .map((i) => ({
      entryId: asString(i.entryId) ?? "",
      problem: asString(i.problem) ?? "",
      requiredCorrection: asString(i.requiredCorrection) ?? "",
    }));

  return {
    ...(entry.content.verdict ? { verdict: entry.content.verdict } : {}),
    ...(asString(details.method) !== undefined ? { method: asString(details.method) } : {}),
    ...(entry.content.justification ? { justification: entry.content.justification } : {}),
    ...(asString(details.counterExample) !== undefined
      ? { counterExample: asString(details.counterExample) }
      : {}),
    ...(asString(details.focus) !== undefined ? { focus: asString(details.focus) } : {}),
    ...(asString(details.targetEntryId) !== undefined
      ? { targetEntryId: asString(details.targetEntryId) }
      : {}),
    ...(asString(details.candidateAnswer) !== undefined
      ? { candidateAnswer: asString(details.candidateAnswer) }
      : {}),
    ...(issues && issues.length > 0 ? { issues } : {}),
  };
}

function buildEntry(
  entry: LedgerEntry,
  filesByEntry: Map<string, GeneratedFileWithData[]>,
  models: Map<UsageAgentRole, string[]>,
  binaries: ExportBinary[],
  documents: DocumentIndex,
): ExportEntry {
  const details = entry.content.details ?? {};
  const role = TOOL_TO_ROLE[entry.tool];
  const body = asString(details.body);

  const documentKeys = DOCUMENT_DETAIL_KEYS[entry.type] ?? [];
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (KNOWN_DETAIL_KEYS.has(k) || documentKeys.includes(k)) continue;
    if (v !== undefined && v !== null && v !== "") extra[k] = v;
  }

  const out: ExportEntry = {
    id: entry._id,
    type: entry.type,
    tool: entry.tool,
    status: entry.status,
    ...(entry.reasoningSpeed ? { reasoningSpeed: entry.reasoningSpeed } : {}),
    createdAt: iso(entry.createdAt),
    dependsOn: [...entry.dependsOn],
    summary: entry.content.summary,
    ...(body ? { body } : {}),
    models: role ? (models.get(role) ?? []) : [],
    ...buildDocumentFields(entry, documents),
    ...(Object.keys(extra).length > 0 ? { extraDetails: extra } : {}),
  };

  if (isComputationType(entry.type)) {
    out.computation = buildComputation(entry, filesByEntry.get(entry._id) ?? [], binaries);
  }
  if (entry.type === "verification") {
    out.verification = buildVerification(entry);
  }
  if (entry.type === "final_answer") {
    const fa = entry.content.finalAnswer ?? body ?? entry.content.summary;
    out.finalAnswer = fa;
  }
  return out;
}

/** The stored records an export is built from. */
export interface ExportRecords {
  conversation: Conversation;
  ledger: Ledger;
  entries: LedgerEntry[];
  messages: ConversationMessage[];
  files: GeneratedFileWithData[];
  usage: UsageBreakdownRow[];
  /** The attached documents, in the order they were attached. */
  documents?: ExportDocumentRecord[];
}

/** Loads the stored content of the documents of a conversation. */
async function loadDocumentRecords(
  conversationId: string,
  entries: LedgerEntry[],
): Promise<ExportDocumentRecord[]> {
  const documents = await documentsRepo.listByConversation(conversationId);
  // Only the page images this conversation's models were given are loaded.
  const viewed = new Map<string, Set<number>>();
  for (const entry of entries) {
    for (const access of entry.artifacts?.documentAccesses ?? []) {
      if (access.kind !== "page_image" || access.fromPage === undefined) continue;
      const pages = viewed.get(access.documentId) ?? new Set<number>();
      pages.add(access.fromPage);
      viewed.set(access.documentId, pages);
    }
  }
  const records: ExportDocumentRecord[] = [];
  for (const document of documents) {
    const original = await documentsRepo.getOriginal(document.sha256);
    const pages =
      document.kind === "pdf" || document.kind === "text"
        ? await documentsRepo.getAllPages(document)
        : [];
    const pageImages: ExportDocumentRecord["pageImages"] = [];
    for (const page of [...(viewed.get(document._id) ?? [])].sort((a, b) => a - b)) {
      const image = await documentsRepo.getPageImage(document.sha256, page);
      if (image) {
        pageImages.push({ page, mimeType: image.mimeType, sha256: image.sha256, data: image.data });
      }
    }
    records.push({
      document,
      ...(original ? { original } : {}),
      pages: pages.map((p) => p.text),
      pageImages,
    });
  }
  return records;
}

/**
 * The files the computations of a ledger produced, with their bytes. A file
 * whose bytes are not in the file store is left out, and the export says of
 * it "file not found in storage".
 */
async function loadGeneratedFiles(ledgerId: string): Promise<GeneratedFileWithData[]> {
  const records = await filesRepo.findByLedger(ledgerId);
  const loaded: Array<GeneratedFileWithData | null> = records.map(() => null);
  await forEachLimited(
    records.map((record, index) => ({ record, index })),
    8,
    async ({ record, index }) => {
      const data = await filesRepo.readData(record);
      if (data) loaded[index] = { ...record, data };
    },
  );
  return loaded.filter((file): file is GeneratedFileWithData => file !== null);
}

/** Load a conversation's records and files and build its export bundle. */
export async function buildExport(conversationId: string, now = new Date()): Promise<ExportBundle> {
  const conversation = await conversationRepo.requireById(conversationId);
  const ledger = await ledgerRepo.requireById(conversation.ledgerId);
  const [entries, messages, files, usage] = await Promise.all([
    ledgerRepo.listEntries(ledger._id),
    conversationRepo.listMessages(conversation._id),
    loadGeneratedFiles(ledger._id),
    usageRepo.breakdown(conversation._id),
  ]);
  const documents = await loadDocumentRecords(conversation._id, entries);
  return buildExportFromRecords(
    { conversation, ledger, entries, messages, files, usage, documents },
    now,
  );
}

/** Pure part of the export: records in, document + `ledger.json` + binaries out. */
export function buildExportFromRecords(records: ExportRecords, now = new Date()): ExportBundle {
  const { conversation, ledger, entries, messages, files, usage } = records;

  const documentRecords = records.documents ?? [];
  const systemPrompts = collectSystemPrompts(conversation.additionalTools, {
    documents: documentRecords.length > 0,
  });
  const promptsSha256 = combinedPromptHash(systemPrompts);
  const header = buildHeader(conversation, ledger, usage, promptsSha256, now);

  const filesByEntry = new Map<string, GeneratedFileWithData[]>();
  for (const f of files) {
    const list = filesByEntry.get(f.entryId) ?? [];
    list.push(f);
    filesByEntry.set(f.entryId, list);
  }
  const models = modelsByRole(usage);
  const binaries: ExportBinary[] = [];
  const { documents: exportDocuments, index: documentIndex } = buildDocuments(
    documentRecords,
    entries,
    binaries,
  );
  const prompts = buildPrompts(ledger, messages, documentIndex);
  const exportEntries = entries.map((e) =>
    buildEntry(e, filesByEntry, models, binaries, documentIndex),
  );

  const document: ExportDocument = {
    header,
    prompts,
    documents: exportDocuments,
    entries: exportEntries,
    systemPrompts,
    messages: buildMessages(messages, documentIndex),
  };

  // Raw records for programmatic consumers. `userId` is dropped, file bytes
  // are replaced by their bundle path, and OpenAI response ids are kept out.
  // What each entry's agent was given from the documents stays on the entry
  // (`artifacts.documentAccesses`, `artifacts.inputDocuments`).
  const { userId: _userId, ...conversationPublic } = conversation;
  void _userId;
  const ledgerJson = {
    exportedAt: header.exportedAt,
    solverAgentVersion: header.solverAgentVersion,
    conversation: conversationPublic,
    ledger,
    messages: messages.filter((m) => m.role !== "system"),
    entries: entries.map((e) => {
      const { openaiResponseIds: _ids, ...artifacts } = e.artifacts ?? {};
      void _ids;
      return { ...e, artifacts };
    }),
    files: exportEntries.flatMap((e) =>
      (e.computation?.files ?? []).map((f) => ({ entryId: e.id, ...f })),
    ),
    // Hashes of the originals, what converted them, where their files are in
    // the bundle, and the pages the entries record as given to a model.
    documents: exportDocuments,
    usage,
    systemPrompts: systemPrompts.map(({ name, label, sha256 }) => ({ name, label, sha256 })),
  };

  const stamp = header.exportedAt.slice(0, 10);
  const fileName = `solver-agent-${slugTitle(conversation.title)}-${stamp}.zip`;

  return { document, ledgerJson, binaries, fileName };
}
