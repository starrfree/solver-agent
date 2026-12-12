import { DocumentKind, DocumentOutlineItem, StoredDocument } from "../db/types";

/** A document as the web application and the export receive it: no bytes, no owner. */
export interface DocumentDto {
  _id: string;
  name: string;
  kind: DocumentKind;
  mimeType: string;
  size: number;
  sha256: string;
  pageCount: number;
  textChars: number;
  outline: DocumentOutlineItem[];
  hasTextLayer: boolean;
  extractor: string;
  conversationId?: string;
  /** The follow-up entry the document came with; absent when it came with the problem. */
  attachedEntryId?: string;
  attachedAt?: Date;
  createdAt: Date;
}

export function toDocumentDto(doc: StoredDocument): DocumentDto {
  return {
    _id: doc._id,
    name: doc.name,
    kind: doc.kind,
    mimeType: doc.mimeType,
    size: doc.size,
    sha256: doc.sha256,
    pageCount: doc.pageCount,
    textChars: doc.textChars,
    outline: doc.outline,
    hasTextLayer: doc.hasTextLayer,
    extractor: doc.extractor,
    ...(doc.conversationId ? { conversationId: doc.conversationId } : {}),
    ...(doc.attachedEntryId ? { attachedEntryId: doc.attachedEntryId } : {}),
    ...(doc.attachedAt ? { attachedAt: doc.attachedAt } : {}),
    createdAt: doc.createdAt,
  };
}
