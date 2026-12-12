import { HttpClient, HttpEvent, HttpResponse } from "@angular/common/http";
import { Injectable, inject } from "@angular/core";
import { Observable } from "rxjs";

import {
  AdditionalTools,
  ConversationResponse,
  ConversationStatus,
  CreateConversationResponse,
  DocumentLimits,
  DocumentPagesResponse,
  DocumentResponse,
  DocumentsResponse,
  EntriesResponse,
  LedgerResponse,
  ListConversationsResponse,
  MessageResponse,
  MessagesResponse,
  ReasoningSpeed,
  SideTalkMessagesResponse,
  SideTalkReplyResponse,
  UsageResponse,
} from "./dto";

const BASE = "/api";

@Injectable({ providedIn: "root" })
export class ApiService {
  private readonly http = inject(HttpClient);

  listConversations(userId: string): Observable<ListConversationsResponse> {
    return this.http.get<ListConversationsResponse>(`${BASE}/conversations`, {
      params: { userId },
    });
  }

  createConversation(input: {
    userId: string;
    problemStatement: string;
    title?: string;
    reasoningSpeed?: ReasoningSpeed;
    additionalTools?: AdditionalTools;
    /** Uploads to attach to the problem (`uploadDocument`). */
    documentIds?: string[];
  }): Observable<CreateConversationResponse> {
    return this.http.post<CreateConversationResponse>(`${BASE}/conversations`, input);
  }

  forkConversation(
    id: string,
    input: { upToCreatedAt: string; title?: string; markSolved?: boolean },
  ): Observable<CreateConversationResponse> {
    return this.http.post<CreateConversationResponse>(
      `${BASE}/conversations/${id}/fork`,
      input,
    );
  }

  getConversation(id: string): Observable<ConversationResponse> {
    return this.http.get<ConversationResponse>(`${BASE}/conversations/${id}`);
  }

  patchConversation(
    id: string,
    patch: {
      title?: string;
      status?: ConversationStatus;
      reasoningSpeed?: ReasoningSpeed;
      additionalTools?: AdditionalTools;
    },
  ): Observable<ConversationResponse> {
    return this.http.patch<ConversationResponse>(`${BASE}/conversations/${id}`, patch);
  }

  pauseConversation(id: string): Observable<ConversationResponse> {
    return this.http.post<ConversationResponse>(
      `${BASE}/conversations/${id}/pause`,
      {},
    );
  }

  resumeConversation(id: string): Observable<ConversationResponse> {
    return this.http.post<ConversationResponse>(
      `${BASE}/conversations/${id}/resume`,
      {},
    );
  }

  /**
   * Ask the backend to (re)generate the read-only solution walkthrough via the
   * Proof Narrator. Progress and the resulting narrative arrive over SSE.
   */
  narrateConversation(id: string): Observable<ConversationResponse> {
    return this.http.post<ConversationResponse>(
      `${BASE}/conversations/${id}/narrate`,
      {},
    );
  }

  deleteConversation(id: string): Observable<void> {
    return this.http.delete<void>(`${BASE}/conversations/${id}`);
  }

  /**
   * Download the shareable export bundle (zip with `report.md`, `report.tex`,
   * `ledger.json`, `artifacts/`, `code/`). The full response is returned so the
   * caller can read the server-suggested file name from `Content-Disposition`.
   */
  exportConversation(id: string): Observable<HttpResponse<Blob>> {
    return this.http.get(`${BASE}/conversations/${id}/export`, {
      observe: "response",
      responseType: "blob",
    });
  }

  listMessages(id: string): Observable<MessagesResponse> {
    return this.http.get<MessagesResponse>(`${BASE}/conversations/${id}/messages`);
  }

  postMessage(
    id: string,
    content: string,
    options?: {
      reasoningSpeed?: ReasoningSpeed;
      additionalTools?: AdditionalTools;
      /** Uploads to attach with this follow-up (`uploadDocument`). */
      documentIds?: string[];
    },
  ): Observable<MessageResponse> {
    return this.http.post<MessageResponse>(`${BASE}/conversations/${id}/messages`, {
      content,
      ...(options?.reasoningSpeed ? { reasoningSpeed: options.reasoningSpeed } : {}),
      ...(options?.additionalTools ? { additionalTools: options.additionalTools } : {}),
      ...(options?.documentIds?.length ? { documentIds: options.documentIds } : {}),
    });
  }

  // --- Documents -----------------------------------------------------------

  /** What may be uploaded: the file extensions. */
  getDocumentLimits(): Observable<DocumentLimits> {
    return this.http.get<DocumentLimits>(`${BASE}/documents/limits`);
  }

  /**
   * Sends a file. The events report how much has been sent, then the
   * document once the server has converted it. The upload belongs to nothing
   * until its id is sent, by the same user, with a problem or a follow-up.
   */
  uploadDocument(file: File, userId: string): Observable<HttpEvent<DocumentResponse>> {
    return this.http.post<DocumentResponse>(`${BASE}/documents`, file, {
      params: { name: file.name, userId },
      headers: { "Content-Type": "application/octet-stream" },
      reportProgress: true,
      observe: "events",
    });
  }

  /** Withdraws an upload that has not been sent with a message. */
  deleteUpload(documentId: string, userId: string): Observable<void> {
    return this.http.delete<void>(`${BASE}/documents/${encodeURIComponent(documentId)}`, {
      params: { userId },
    });
  }

  listDocuments(id: string): Observable<DocumentsResponse> {
    return this.http.get<DocumentsResponse>(`${BASE}/conversations/${id}/documents`);
  }

  /** The text of pages `from` to `to`, as the models are given it. */
  getDocumentPages(
    id: string,
    documentId: string,
    from: number,
    to: number,
  ): Observable<DocumentPagesResponse> {
    return this.http.get<DocumentPagesResponse>(
      `${BASE}/conversations/${id}/documents/${encodeURIComponent(documentId)}/pages`,
      { params: { from: String(from), to: String(to) } },
    );
  }

  /** Address of the picture of a page, as the models are shown it. */
  documentPageImageUrl(id: string, documentId: string, page: number): string {
    return `${BASE}/conversations/${id}/documents/${encodeURIComponent(documentId)}/pages/${page}/image`;
  }

  /** Address of the file as it was uploaded. */
  documentOriginalUrl(id: string, documentId: string): string {
    return `${BASE}/conversations/${id}/documents/${encodeURIComponent(documentId)}/original`;
  }

  listSideTalk(id: string): Observable<SideTalkMessagesResponse> {
    return this.http.get<SideTalkMessagesResponse>(
      `${BASE}/conversations/${id}/side-talk`,
    );
  }

  askSideTalk(
    id: string,
    content: string,
    webSearch = false,
  ): Observable<SideTalkReplyResponse> {
    return this.http.post<SideTalkReplyResponse>(
      `${BASE}/conversations/${id}/side-talk`,
      { content, webSearch },
    );
  }

  clearSideTalk(id: string): Observable<void> {
    return this.http.delete<void>(`${BASE}/conversations/${id}/side-talk`);
  }

  deleteSideTalkMessage(id: string, messageId: string): Observable<void> {
    return this.http.delete<void>(
      `${BASE}/conversations/${id}/side-talk/${messageId}`,
    );
  }

  getLedger(id: string): Observable<LedgerResponse> {
    return this.http.get<LedgerResponse>(`${BASE}/conversations/${id}/ledger`);
  }

  getUsage(id: string): Observable<UsageResponse> {
    return this.http.get<UsageResponse>(`${BASE}/conversations/${id}/usage`);
  }

  listEntries(id: string, since?: string): Observable<EntriesResponse> {
    const params: Record<string, string> = {};
    if (since) params["since"] = since;
    return this.http.get<EntriesResponse>(`${BASE}/conversations/${id}/ledger/entries`, {
      params,
    });
  }
}
