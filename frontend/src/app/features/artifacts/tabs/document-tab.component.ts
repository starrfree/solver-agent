import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from "@angular/core";

import { ApiService } from "../../../core/api/api.service";
import {
  DocumentAccess,
  DocumentFinding,
  InputDocumentRef,
  LedgerEntry,
} from "../../../core/api/dto";
import { ConversationStoreService } from "../../../core/state/conversation-store.service";
import { DocumentPagesService } from "../../../core/state/document-pages.service";
import { formatBytes } from "../../../core/utils/bytes";
import { READER_LABEL, describeAccess } from "../../../core/utils/documents";
import { IconComponent } from "../../../shared/icon.component";
import { SpinnerComponent } from "../../../shared/spinner.component";

/** Pages of text shown at first for one access, and added by "Show more". */
const PAGES_STEP = 5;

interface AccessCard {
  index: number;
  access: DocumentAccess;
  documentName: string;
  what: string;
  agent: string;
  icon: string;
  /** First page concerned, to open the Documents view there. */
  firstPage: number | undefined;
}

interface PageText {
  page: number;
  /** `undefined` while the text is being fetched. */
  text: string | undefined;
  failed: boolean;
}

interface FindingCard {
  finding: DocumentFinding;
  documentName: string;
  check: string;
  /** False when the document or the page cited is not one of the conversation's. */
  canOpen: boolean;
}

interface InputCard {
  ref: InputDocumentRef;
  documentName: string;
  size: string;
}

const CHECK_LABEL: Record<DocumentFinding["quoteCheck"], string> = {
  verified: "Quote found on the page",
  not_found: "Quote not found on the page",
  no_quote: "No quote given",
  no_such_page: "No such page",
};

/**
 * What the agent behind a ledger entry was given from the attached
 * documents: the exact text of the pages, the pictures of the pages viewed,
 * the searches made, and the files placed in the sandbox. For a Document
 * Reader entry, also the passages it reported, each with the result of
 * looking for its quote on the page it cites.
 */
@Component({
  selector: "sa-document-tab",
  standalone: true,
  imports: [IconComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<div class="wrap">
    @if (findings().length > 0) {
      <section>
        <h3>Passages reported</h3>
        <p class="lead">
          The quotes are checked by the server against the stored text of the page cited, not by
          a model.
        </p>
        @for (card of findings(); track $index) {
          <article class="finding" [class.unverified]="!card.finding.verified">
            <header>
              <button
                type="button"
                class="where"
                [disabled]="!card.canOpen"
                (click)="open(card.finding.documentId, card.finding.page)"
                title="Open this page in the Documents view"
              >
                <sa-icon name="file-text" [size]="13" />
                <span class="doc-name">{{ card.documentName }}</span>
                <span>p. {{ card.finding.page }}</span>
              </button>
              <span class="check" [class.ok]="card.finding.verified">
                <sa-icon [name]="card.finding.verified ? 'check' : 'triangle-alert'" [size]="12" />
                {{ card.check }}
              </span>
            </header>
            @if (card.finding.quote) {
              <blockquote>{{ card.finding.quote }}</blockquote>
            }
            @if (card.finding.comment) {
              <p class="comment">{{ card.finding.comment }}</p>
            }
          </article>
        }
      </section>
    }

    @if (accesses().length > 0) {
      <section>
        <h3>Given to the model</h3>
        <p class="lead">
          Exactly what was handed over, as recorded when it happened. Nothing else of the
          documents reached this agent.
        </p>
        @for (card of accesses(); track card.index) {
          <article class="access" [class.open]="isOpen(card.index)">
            <button type="button" class="access-head" (click)="toggle(card)">
              <sa-icon [name]="isOpen(card.index) ? 'chevron-down' : 'chevron-right'" [size]="14" />
              <sa-icon [name]="card.icon" [size]="14" />
              <span class="access-text">
                <span class="doc-name">{{ card.documentName }}</span>
                <span class="access-what">{{ card.what }}</span>
              </span>
              <span class="agent">{{ card.agent }}</span>
            </button>
            @if (isOpen(card.index)) {
              <div class="access-body">
                <div class="access-meta">
                  <span title="SHA-256 of exactly what was given: {{ card.access.contentSha256 }}">
                    Content hash
                    <span class="mono">{{ card.access.contentSha256.slice(0, 16) }}…</span>
                  </span>
                  @if (card.firstPage !== undefined) {
                    <button
                      type="button"
                      class="link"
                      (click)="open(card.access.documentId, card.firstPage)"
                    >
                      Open in Documents
                    </button>
                  }
                </div>

                @switch (card.access.kind) {
                  @case ("text") {
                    @for (page of pagesOf(card); track page.page) {
                      <div class="page">
                        <span class="page-label">Page {{ page.page }}</span>
                        @if (page.text !== undefined) {
                          @if (page.text === "") {
                            <p class="quiet">No text on this page.</p>
                          } @else {
                            <pre>{{ page.text }}</pre>
                          }
                        } @else if (page.failed) {
                          <p class="quiet">The text of this page could not be loaded.</p>
                        } @else {
                          <sa-spinner [size]="14" />
                        }
                      </div>
                    }
                    @if (remaining(card) > 0) {
                      <button type="button" class="link" (click)="showMore(card)">
                        Show more ({{ remaining(card) }} more
                        {{ remaining(card) === 1 ? "page" : "pages" }})
                      </button>
                    }
                  }
                  @case ("page_image") {
                    @if (imageUrl(card.access); as url) {
                      <img
                        [src]="url"
                        [alt]="'Page ' + card.access.fromPage + ' of ' + card.documentName"
                        loading="lazy"
                      />
                    }
                  }
                  @case ("search") {
                    <p class="search">
                      Searched for <strong>“{{ card.access.query }}”</strong>.
                      @if (card.access.pages?.length) {
                        Excerpts around the matches were given, from
                        {{ card.access.pages!.length === 1 ? "page" : "pages" }}:
                      } @else {
                        Nothing matched.
                      }
                    </p>
                    @if (card.access.pages?.length) {
                      <div class="page-chips">
                        @for (p of card.access.pages!; track p) {
                          <button type="button" class="chip" (click)="open(card.access.documentId, p)">
                            p. {{ p }}
                          </button>
                        }
                      </div>
                      <p class="quiet">
                        Only the excerpts were given, not the whole pages. A page read in full
                        afterwards has its own line.
                      </p>
                    }
                  }
                }
              </div>
            }
          </article>
        }
      </section>
    }

    @if (inputs().length > 0) {
      <section>
        <h3>Files given to the code</h3>
        <p class="lead">
          Placed in the sandbox, read-only, for the code of this entry. The model saw of them
          only what the code printed (see Output).
        </p>
        <ul class="inputs">
          @for (card of inputs(); track card.ref.documentId) {
            <li>
              <sa-icon name="table" [size]="14" />
              <span class="input-text">
                <span class="doc-name">{{ card.documentName }}</span>
                <span class="quiet">
                  as <span class="mono">{{ card.ref.fileName }}</span> · {{ card.size }} ·
                  <span class="mono" [title]="card.ref.sha256">{{ card.ref.sha256.slice(0, 10) }}</span>
                </span>
              </span>
              <button type="button" class="link" (click)="open(card.ref.documentId)">Open</button>
            </li>
          }
        </ul>
      </section>
    }

    @if (findings().length === 0 && accesses().length === 0 && inputs().length === 0) {
      <p class="empty">This entry recorded nothing from the attached documents.</p>
    }
  </div>`,
  styles: [
    `
      :host {
        display: block;
        height: 100%;
      }
      .wrap {
        height: 100%;
        overflow: auto;
        padding: 14px 16px 28px;
        display: flex;
        flex-direction: column;
        gap: 22px;
      }
      section {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      h3 {
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--sa-text-subtle);
      }
      .lead,
      .quiet {
        margin: 0;
        font-size: var(--sa-fs-xs);
        line-height: 1.45;
        color: var(--sa-text-subtle);
      }
      .empty {
        color: var(--sa-text-subtle);
        font-style: italic;
        font-size: var(--sa-fs-sm);
      }
      .mono {
        font-family: var(--sa-font-mono);
      }
      .doc-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-weight: 600;
        color: var(--sa-text);
      }
      .link {
        color: var(--sa-accent);
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        align-self: flex-start;
      }
      .link:hover {
        text-decoration: underline;
      }

      .finding {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 10px 12px;
        border: 1px solid var(--sa-border);
        border-left: 3px solid var(--sa-success);
        border-radius: var(--sa-radius-md);
        background: var(--sa-bg-elev);
      }
      .finding.unverified {
        border-left-color: var(--sa-warning);
      }
      .finding header {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 6px 10px;
      }
      .where {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        font-size: var(--sa-fs-sm);
        color: var(--sa-text-muted);
      }
      .where:hover:not(:disabled) .doc-name {
        text-decoration: underline;
      }
      .where:disabled {
        cursor: default;
      }
      .check {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 2px 8px;
        border-radius: var(--sa-radius-full);
        background: var(--sa-warning-soft);
        color: var(--sa-warning);
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        white-space: nowrap;
      }
      .check.ok {
        background: var(--sa-success-soft);
        color: var(--sa-success);
      }
      blockquote {
        margin: 0;
        padding: 2px 0 2px 12px;
        border-left: 2px solid var(--sa-border-strong, var(--sa-border));
        font-size: var(--sa-fs-sm);
        line-height: 1.5;
        color: var(--sa-text);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .comment {
        margin: 0;
        font-size: var(--sa-fs-sm);
        line-height: 1.5;
        color: var(--sa-text-muted);
      }

      .access {
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-bg-elev);
        overflow: hidden;
      }
      .access-head {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 8px 10px;
        text-align: left;
        color: var(--sa-text-muted);
      }
      .access-head:hover {
        background: var(--sa-surface-hover);
      }
      .access-text {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-width: 0;
        font-size: var(--sa-fs-sm);
        line-height: 1.3;
      }
      .access-what {
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-muted);
      }
      .agent {
        flex-shrink: 0;
        padding: 1px 8px;
        border-radius: var(--sa-radius-full);
        border: 1px solid var(--sa-border);
        background: var(--sa-surface);
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-muted);
        white-space: nowrap;
      }
      .access-body {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 10px 12px 12px;
        border-top: 1px solid var(--sa-border);
      }
      .access-meta {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 6px 12px;
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-subtle);
      }
      .page {
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .page-label {
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        color: var(--sa-text-muted);
      }
      pre {
        margin: 0;
        padding: 10px 12px;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-bg);
        font-family: var(--sa-font-mono);
        font-size: var(--sa-fs-xs);
        line-height: 1.55;
        color: var(--sa-text);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      img {
        display: block;
        max-width: 100%;
        height: auto;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: #fff;
      }
      .search {
        margin: 0;
        font-size: var(--sa-fs-sm);
        line-height: 1.5;
        color: var(--sa-text-muted);
      }
      .search strong {
        color: var(--sa-text);
      }
      .page-chips {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
      }
      .chip {
        padding: 2px 9px;
        border-radius: var(--sa-radius-full);
        border: 1px solid var(--sa-border);
        background: var(--sa-surface);
        font-size: var(--sa-fs-xs);
        font-variant-numeric: tabular-nums;
        color: var(--sa-text-muted);
      }
      .chip:hover {
        border-color: var(--sa-accent);
        color: var(--sa-text);
      }
      .inputs {
        margin: 0;
        padding: 0;
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .inputs li {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 10px;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-bg-elev);
        color: var(--sa-text-muted);
      }
      .input-text {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-width: 0;
        font-size: var(--sa-fs-sm);
        line-height: 1.3;
      }
      .inputs .link {
        align-self: center;
      }
    `,
  ],
})
export class DocumentTabComponent {
  private readonly store = inject(ConversationStoreService);
  private readonly api = inject(ApiService);
  private readonly pages = inject(DocumentPagesService);

  readonly entry = input<LedgerEntry | null>(null);

  /** Which accesses are unfolded, by index. */
  private readonly opened = signal<ReadonlySet<number>>(new Set());
  /** How many pages of text each unfolded access shows, by index. */
  private readonly shown = signal<ReadonlyMap<number, number>>(new Map());

  readonly accesses = computed<AccessCard[]>(() => {
    const documents = this.store.documentsById();
    return (this.entry()?.artifacts?.documentAccesses ?? []).map((access, index) => ({
      index,
      access,
      documentName: documents.get(access.documentId)?.name ?? access.documentId,
      what: describeAccess(access),
      agent: READER_LABEL[access.agent] ?? access.agent,
      icon: access.kind === "page_image" ? "eye" : access.kind === "search" ? "search" : "file-text",
      firstPage: access.kind === "search" ? access.pages?.[0] : access.fromPage,
    }));
  });

  readonly findings = computed<FindingCard[]>(() => {
    const entry = this.entry();
    if (entry?.type !== "document_lookup") return [];
    const raw = entry.content.details?.["findings"];
    if (!Array.isArray(raw)) return [];
    const documents = this.store.documentsById();
    return (raw as DocumentFinding[])
      .filter((f) => f && typeof f.documentId === "string" && typeof f.page === "number")
      .map((finding) => {
        const doc = documents.get(finding.documentId);
        return {
          finding,
          documentName: doc?.name ?? finding.documentName ?? finding.documentId,
          check: CHECK_LABEL[finding.quoteCheck] ?? "Not checked",
          canOpen: Boolean(doc) && finding.quoteCheck !== "no_such_page",
        };
      });
  });

  readonly inputs = computed<InputCard[]>(() => {
    const documents = this.store.documentsById();
    return (this.entry()?.artifacts?.inputDocuments ?? []).map((ref) => ({
      ref,
      documentName: documents.get(ref.documentId)?.name ?? ref.documentId,
      size: formatBytes(ref.size),
    }));
  });

  /** Changes only when another entry is shown, not when the entry is updated. */
  private readonly entryId = computed(() => this.entry()?._id ?? null);

  constructor() {
    // Another entry: fold everything, then unfold its first access.
    effect(() => {
      if (this.entryId() === null) return;
      untracked(() => {
        this.opened.set(new Set());
        this.shown.set(new Map());
        const cards = this.accesses();
        if (cards.length > 0) this.toggle(cards[0]);
      });
    });
  }

  isOpen(index: number): boolean {
    return this.opened().has(index);
  }

  toggle(card: AccessCard): void {
    const open = !this.opened().has(card.index);
    this.opened.update((set) => {
      const next = new Set(set);
      if (open) next.add(card.index);
      else next.delete(card.index);
      return next;
    });
    if (open) this.load(card, this.shownCount(card));
  }

  showMore(card: AccessCard): void {
    const count = this.shownCount(card) + PAGES_STEP;
    this.shown.update((map) => new Map(map).set(card.index, count));
    this.load(card, count);
  }

  /** The pages of a text access that are shown, with their stored text. */
  pagesOf(card: AccessCard): PageText[] {
    const from = card.access.fromPage ?? 1;
    const to = Math.min(card.access.toPage ?? from, from + this.shownCount(card) - 1);
    const pages: PageText[] = [];
    for (let page = from; page <= to; page++) {
      pages.push({
        page,
        text: this.pages.text(card.access.documentId, page),
        failed: this.pages.failed(card.access.documentId, page),
      });
    }
    return pages;
  }

  /** Pages of a text access not shown yet. */
  remaining(card: AccessCard): number {
    const from = card.access.fromPage ?? 1;
    const total = (card.access.toPage ?? from) - from + 1;
    return Math.max(0, total - this.shownCount(card));
  }

  imageUrl(access: DocumentAccess): string | null {
    const conversationId = this.store.selectedConversationId();
    if (!conversationId || access.fromPage === undefined) return null;
    return this.api.documentPageImageUrl(conversationId, access.documentId, access.fromPage);
  }

  /** Shows a document, and a page of it, in the Documents view. */
  open(documentId: string, page?: number): void {
    this.store.showDocument(documentId, page);
  }

  private shownCount(card: AccessCard): number {
    return this.shown().get(card.index) ?? PAGES_STEP;
  }

  private load(card: AccessCard, count: number): void {
    if (card.access.kind !== "text") return;
    const conversationId = this.store.selectedConversationId();
    const from = card.access.fromPage;
    if (!conversationId || from === undefined) return;
    const to = Math.min(card.access.toPage ?? from, from + count - 1);
    this.pages.ensure(conversationId, card.access.documentId, from, to);
  }
}
