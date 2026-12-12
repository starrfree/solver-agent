import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  output,
  signal,
  untracked,
} from "@angular/core";

import { ApiService } from "../../core/api/api.service";
import { AttachedDocument } from "../../core/api/dto";
import { ConversationStoreService } from "../../core/state/conversation-store.service";
import { DocumentPagesService } from "../../core/state/document-pages.service";
import { formatBytes } from "../../core/utils/bytes";
import {
  DocumentCoverage,
  MountMark,
  PageMark,
  READER_LABEL,
  documentExtent,
  documentIcon,
} from "../../core/utils/documents";
import { CopyButtonComponent } from "../../shared/copy-button.component";
import { EmptyStateComponent } from "../../shared/empty-state.component";
import { IconComponent } from "../../shared/icon.component";
import { SpinnerComponent } from "../../shared/spinner.component";

/** One line of the list of documents. */
interface DocumentRow {
  doc: AttachedDocument;
  icon: string;
  meta: string;
  origin: string;
  /** Share of the pages given in full, and as excerpts only, from 0 to 100. */
  fullPercent: number;
  excerptPercent: number;
  /** The coverage in words. */
  coverageLabel: string;
  /** False for a data file, which has no pages to cover. */
  hasPages: boolean;
}

/** One cell of the strip of pages. */
interface PageCell {
  page: number;
  state: "full" | "excerpt" | "none";
  title: string;
}

/** One line under a page: who was given it, how, and where it is recorded. */
interface MarkLine {
  entryId: string;
  agent: string;
  what: string;
  icon: string;
}

const EMPTY_COVERAGE: DocumentCoverage = {
  pages: new Map(),
  fullPages: 0,
  excerptPages: 0,
  mounts: [],
};

/**
 * The documents of the conversation, and what the models were given of
 * them. The text and the pictures shown are the ones the models receive;
 * the marks next to them come from the ledger entries. A page without a
 * mark was given to no model.
 */
@Component({
  selector: "sa-documents-view",
  standalone: true,
  imports: [CopyButtonComponent, EmptyStateComponent, IconComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (rows().length === 0) {
      <sa-empty-state
        icon="files"
        title="No documents attached"
        message="Attach files when you start a problem, or with the paperclip next to a follow-up. What the models read of them is shown here."
        [showCta]="false"
      />
    } @else {
      <div class="docs">
        <aside class="list" aria-label="Documents">
          <div class="list-head">
            <sa-icon name="files" [size]="15" />
            <span>Documents</span>
            <span class="count">{{ rows().length }}</span>
          </div>
          <ul>
            @for (row of rows(); track row.doc._id) {
              <li>
                <button
                  type="button"
                  class="doc"
                  [class.active]="row.doc._id === selected()?._id"
                  (click)="select(row.doc._id)"
                >
                  <span class="doc-top">
                    <sa-icon [name]="row.icon" [size]="14" />
                    <span class="doc-name" [title]="row.doc.name">{{ row.doc.name }}</span>
                  </span>
                  <span class="doc-meta">{{ row.meta }}</span>
                  <span class="doc-meta">
                    {{ row.origin }} · <span class="mono">{{ shortHash(row.doc.sha256) }}</span>
                  </span>
                  @if (row.hasPages) {
                    <span class="bar" aria-hidden="true">
                      <span class="bar-full" [style.width.%]="row.fullPercent"></span>
                      <span class="bar-excerpt" [style.width.%]="row.excerptPercent"></span>
                    </span>
                  }
                  <span class="doc-coverage">{{ row.coverageLabel }}</span>
                </button>
              </li>
            }
          </ul>
          <p class="legend">
            <span class="swatch full"></span> given in full
            <span class="swatch excerpt"></span> search excerpts only
            <span class="swatch none"></span> not given
          </p>
        </aside>

        @if (selected(); as doc) {
          <section class="viewer">
            <header class="viewer-head">
              <div class="viewer-title">
                <sa-icon [name]="iconOf(doc)" [size]="16" />
                <h2 [title]="doc.name">{{ doc.name }}</h2>
                <a
                  class="action"
                  [href]="originalUrl(doc)"
                  [attr.download]="doc.name"
                  title="Download the file as it was uploaded"
                >
                  <sa-icon name="download" [size]="13" />
                  <span>Original</span>
                </a>
              </div>
              <dl class="facts">
                <div>
                  <dt>Size</dt>
                  <dd>{{ size(doc) }} · {{ extent(doc) }}</dd>
                </div>
                <div>
                  <dt>SHA-256</dt>
                  <dd class="hash">
                    <span class="mono" [title]="doc.sha256">{{ doc.sha256 }}</span>
                    <sa-copy-button [value]="doc.sha256" />
                  </dd>
                </div>
                @if (doc.extractor && doc.extractor !== 'none') {
                  <div>
                    <dt>Converted by</dt>
                    <dd class="mono">{{ doc.extractor }}</dd>
                  </div>
                }
              </dl>
              @if (doc.kind === "pdf" && !doc.hasTextLayer) {
                <p class="note">
                  <sa-icon name="triangle-alert" [size]="13" />
                  This PDF has no text layer (it is probably a scan). The models can only view
                  its pages as pictures.
                </p>
              }
            </header>

            @if (mounts().length > 0) {
              <div class="mounts">
                <span class="section-label">Given to code</span>
                <ul>
                  @for (mount of mounts(); track $index) {
                    <li>
                      <sa-icon name="terminal" [size]="13" />
                      <span>
                        {{ agentLabel(mount) }} — as <span class="mono">{{ mount.fileName }}</span>
                      </span>
                      <button type="button" class="entry-link" (click)="jumpToEntry.emit(mount.entryId)">
                        <sa-icon name="link" [size]="11" />
                        {{ shortId(mount.entryId) }}
                      </button>
                    </li>
                  }
                </ul>
              </div>
            }

            @if (doc.kind === "data") {
              <div class="data-note">
                <p>
                  A data file is never read into a model's context. It is placed in the sandbox,
                  read-only, for the code of the computations that ask for it. Each time is
                  listed above, with the entry that holds the code and its output.
                </p>
                @if (mounts().length === 0) {
                  <p class="quiet">No computation has been given this file.</p>
                }
              </div>
            } @else {
              <div class="toolbar">
                <div class="pager">
                  <button
                    type="button"
                    class="icon-btn"
                    [disabled]="!canStep(-1)"
                    (click)="step(-1)"
                    aria-label="Previous page"
                    title="Previous page"
                  >
                    <sa-icon name="chevron-left" [size]="15" />
                  </button>
                  <span class="page-of">Page {{ page() }} of {{ doc.pageCount }}</span>
                  <button
                    type="button"
                    class="icon-btn"
                    [disabled]="!canStep(1)"
                    (click)="step(1)"
                    aria-label="Next page"
                    title="Next page"
                  >
                    <sa-icon name="chevron-right" [size]="15" />
                  </button>
                </div>
                @if (doc.pageCount > 1) {
                  <label class="check">
                    <input
                      type="checkbox"
                      [checked]="onlyGiven()"
                      (change)="setOnlyGiven($any($event.target).checked)"
                    />
                    <span>Only pages given to a model</span>
                  </label>
                }
                @if (canToggleMode()) {
                  <div class="mode" role="radiogroup" aria-label="Show the page as">
                    <button
                      type="button"
                      role="radio"
                      [attr.aria-checked]="mode() === 'text'"
                      [class.active]="mode() === 'text'"
                      (click)="mode.set('text')"
                    >
                      <sa-icon name="text-align-start" [size]="13" />
                      Text
                    </button>
                    <button
                      type="button"
                      role="radio"
                      [attr.aria-checked]="mode() === 'image'"
                      [class.active]="mode() === 'image'"
                      (click)="mode.set('image')"
                    >
                      <sa-icon name="image" [size]="13" />
                      Image
                    </button>
                  </div>
                }
              </div>

              @if (doc.pageCount > 1) {
                <div class="strip" role="list" aria-label="Pages">
                  @for (cell of cells(); track cell.page) {
                    <button
                      type="button"
                      role="listitem"
                      class="cell"
                      [class.full]="cell.state === 'full'"
                      [class.excerpt]="cell.state === 'excerpt'"
                      [class.current]="cell.page === page()"
                      [title]="cell.title"
                      [attr.aria-label]="cell.title"
                      (click)="goTo(cell.page)"
                    ></button>
                  }
                </div>
              }

              @if (doc.outline.length > 0) {
                <details class="outline">
                  <summary>Outline</summary>
                  <ul>
                    @for (item of doc.outline; track $index) {
                      <li [style.padding-left.px]="(item.level - 1) * 14">
                        <button type="button" (click)="goTo(item.page)">
                          <span class="outline-title">{{ item.title }}</span>
                          <span class="outline-page">{{ item.page }}</span>
                        </button>
                      </li>
                    }
                  </ul>
                </details>
              }

              <div class="page-area">
                <div class="marks">
                  @if (marks().length === 0) {
                    <span class="mark none">
                      <sa-icon name="circle" [size]="11" />
                      No model was given this page.
                    </span>
                  } @else {
                    @for (mark of marks(); track $index) {
                      <span class="mark">
                        <sa-icon [name]="mark.icon" [size]="12" />
                        <span>
                          <strong>{{ mark.agent }}</strong> — {{ mark.what }}
                        </span>
                        <button
                          type="button"
                          class="entry-link"
                          (click)="jumpToEntry.emit(mark.entryId)"
                          title="Show the ledger entry that recorded this"
                        >
                          <sa-icon name="link" [size]="11" />
                          {{ shortId(mark.entryId) }}
                        </button>
                      </span>
                    }
                  }
                </div>

                @if (mode() === "text") {
                  @if (pageText(); as text) {
                    <pre class="page-text">{{ text }}</pre>
                  } @else if (pageText() === "") {
                    <p class="quiet page-empty">
                      No text was extracted from this page. The models can only view it as a
                      picture.
                    </p>
                  } @else if (pageFailed()) {
                    <p class="quiet page-empty">The text of this page could not be loaded.</p>
                  } @else {
                    <div class="page-loading"><sa-spinner [size]="18" /></div>
                  }
                } @else {
                  <div class="page-image">
                    @if (imageFailedUrl() === imageUrl()) {
                      <p class="quiet page-empty">The picture of this page could not be drawn.</p>
                    } @else {
                      <img
                        [src]="imageUrl()"
                        [alt]="'Page ' + page() + ' of ' + doc.name"
                        (error)="imageFailedUrl.set(imageUrl())"
                      />
                    }
                  </div>
                }
              </div>
            }
          </section>
        }
      </div>
    }
  `,
  styles: [
    `
      :host {
        display: flex;
        flex: 1 1 auto;
        min-height: 0;
      }
      sa-empty-state {
        margin: auto;
      }
      .docs {
        display: flex;
        flex: 1 1 auto;
        min-height: 0;
        min-width: 0;
      }
      .mono {
        font-family: var(--sa-font-mono);
      }
      .quiet {
        color: var(--sa-text-subtle);
        font-size: var(--sa-fs-sm);
      }

      /* ── List ── */
      .list {
        flex: 0 0 300px;
        display: flex;
        flex-direction: column;
        min-height: 0;
        border-right: 1px solid var(--sa-border);
        background: var(--sa-bg-elev);
      }
      .list-head {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 16px;
        border-bottom: 1px solid var(--sa-border);
        font-size: var(--sa-fs-sm);
        font-weight: 600;
        color: var(--sa-text);
      }
      .count {
        padding: 1px 7px;
        border-radius: var(--sa-radius-full);
        background: var(--sa-surface);
        border: 1px solid var(--sa-border);
        font-size: var(--sa-fs-xs);
        font-weight: 500;
        color: var(--sa-text-muted);
      }
      .list ul {
        flex: 1 1 auto;
        overflow-y: auto;
        margin: 0;
        padding: 8px;
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .doc {
        display: flex;
        flex-direction: column;
        gap: 3px;
        width: 100%;
        padding: 9px 10px;
        text-align: left;
        border: 1px solid transparent;
        border-radius: var(--sa-radius-md);
        transition:
          background var(--sa-transition-fast),
          border-color var(--sa-transition-fast);
      }
      .doc:hover {
        background: var(--sa-surface-hover);
      }
      .doc.active {
        background: var(--sa-accent-soft);
        border-color: color-mix(in srgb, var(--sa-accent) 36%, transparent);
      }
      .doc-top {
        display: flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
        color: var(--sa-text-muted);
      }
      .doc-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--sa-fs-sm);
        font-weight: 600;
        color: var(--sa-text);
      }
      .doc-meta {
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-subtle);
      }
      .bar {
        display: flex;
        height: 5px;
        margin-top: 4px;
        border-radius: 3px;
        overflow: hidden;
        background: var(--sa-surface-active);
      }
      .bar-full {
        background: var(--sa-type-document-read);
      }
      .bar-excerpt {
        background: color-mix(in srgb, var(--sa-type-document-reader) 70%, transparent);
      }
      .doc-coverage {
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-muted);
      }
      .legend {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px 6px;
        margin: 0;
        padding: 10px 16px;
        border-top: 1px solid var(--sa-border);
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-subtle);
      }
      .swatch {
        display: inline-block;
        width: 9px;
        height: 9px;
        margin-left: 6px;
        border-radius: 2px;
        background: var(--sa-surface-active);
        border: 1px solid var(--sa-border);
      }
      .swatch:first-child {
        margin-left: 0;
      }
      .swatch.full {
        background: var(--sa-type-document-read);
        border-color: transparent;
      }
      .swatch.excerpt {
        background: color-mix(in srgb, var(--sa-type-document-reader) 70%, transparent);
        border-color: transparent;
      }

      /* ── Viewer ── */
      .viewer {
        flex: 1 1 auto;
        display: flex;
        flex-direction: column;
        min-width: 0;
        min-height: 0;
        overflow-y: auto;
      }
      .viewer-head {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 14px 24px;
        border-bottom: 1px solid var(--sa-border);
      }
      .viewer-title {
        display: flex;
        align-items: center;
        gap: 9px;
        min-width: 0;
        color: var(--sa-text-muted);
      }
      .viewer-title h2 {
        flex: 1 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--sa-fs-md);
        font-weight: 600;
        color: var(--sa-text);
      }
      .action {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
        padding: 5px 10px;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-surface);
        color: var(--sa-text);
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        text-decoration: none;
      }
      .action:hover {
        border-color: var(--sa-text-muted);
      }
      .facts {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 28px;
        margin: 0;
        font-size: var(--sa-fs-xs);
      }
      .facts > div {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .facts dt {
        color: var(--sa-text-subtle);
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .facts dd {
        margin: 0;
        color: var(--sa-text-muted);
        min-width: 0;
      }
      .hash {
        display: flex;
        align-items: center;
        gap: 2px;
      }
      .hash .mono {
        max-width: 280px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .note {
        display: flex;
        align-items: center;
        gap: 7px;
        margin: 0;
        padding: 7px 10px;
        border-radius: var(--sa-radius-md);
        background: var(--sa-warning-soft);
        color: var(--sa-warning);
        font-size: var(--sa-fs-xs);
      }
      .section-label {
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--sa-text-subtle);
      }
      .mounts {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 12px 24px;
        border-bottom: 1px solid var(--sa-border);
      }
      .mounts ul {
        margin: 0;
        padding: 0;
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .mounts li {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: var(--sa-fs-sm);
        color: var(--sa-text-muted);
      }
      .data-note {
        padding: 18px 24px;
        max-width: 720px;
        font-size: var(--sa-fs-sm);
        line-height: var(--sa-line-base);
        color: var(--sa-text-muted);
      }
      .entry-link {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 1px 7px;
        border-radius: var(--sa-radius-full);
        border: 1px solid var(--sa-border);
        background: var(--sa-surface);
        font-family: var(--sa-font-mono);
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-muted);
      }
      .entry-link:hover {
        border-color: var(--sa-accent);
        color: var(--sa-text);
      }

      .toolbar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px 18px;
        padding: 10px 24px;
      }
      .pager {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .page-of {
        min-width: 96px;
        text-align: center;
        font-size: var(--sa-fs-sm);
        font-variant-numeric: tabular-nums;
        color: var(--sa-text);
      }
      .icon-btn {
        display: grid;
        place-items: center;
        width: 26px;
        height: 26px;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-surface);
        color: var(--sa-text-muted);
      }
      .icon-btn:hover:not(:disabled) {
        border-color: var(--sa-accent);
        color: var(--sa-text);
      }
      .icon-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .check {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-muted);
        cursor: pointer;
      }
      .mode {
        display: inline-flex;
        margin-left: auto;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        overflow: hidden;
      }
      .mode button {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 4px 10px;
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        color: var(--sa-text-muted);
        background: var(--sa-surface);
      }
      .mode button.active {
        background: var(--sa-accent-soft);
        color: var(--sa-text);
      }
      .strip {
        display: flex;
        flex-wrap: wrap;
        gap: 3px;
        padding: 0 24px 10px;
      }
      .cell {
        width: 12px;
        height: 14px;
        border-radius: 2px;
        background: var(--sa-surface-active);
        border: 1px solid transparent;
      }
      .cell.full {
        background: var(--sa-type-document-read);
      }
      .cell.excerpt {
        background: color-mix(in srgb, var(--sa-type-document-reader) 70%, transparent);
      }
      .cell:hover {
        border-color: var(--sa-text-muted);
      }
      .cell.current {
        border-color: var(--sa-text);
        box-shadow: 0 0 0 1px var(--sa-text);
      }
      .outline {
        margin: 0 24px 10px;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-surface);
        font-size: var(--sa-fs-sm);
      }
      .outline summary {
        padding: 7px 12px;
        cursor: pointer;
        font-size: var(--sa-fs-xs);
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--sa-text-muted);
      }
      .outline ul {
        max-height: 240px;
        overflow-y: auto;
        margin: 0;
        padding: 4px 8px 8px;
        list-style: none;
        border-top: 1px solid var(--sa-border);
      }
      .outline li button {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 12px;
        width: 100%;
        padding: 3px 6px;
        border-radius: var(--sa-radius-sm);
        text-align: left;
        color: var(--sa-text-muted);
      }
      .outline li button:hover {
        background: var(--sa-surface-hover);
        color: var(--sa-text);
      }
      .outline-page {
        font-variant-numeric: tabular-nums;
        color: var(--sa-text-subtle);
      }

      .page-area {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 4px 24px 40px;
      }
      .marks {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .mark {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: var(--sa-fs-sm);
        color: var(--sa-text-muted);
      }
      .mark strong {
        color: var(--sa-text);
        font-weight: 600;
      }
      .mark sa-icon {
        color: var(--sa-type-document-read);
      }
      .mark.none,
      .mark.none sa-icon {
        color: var(--sa-text-subtle);
      }
      .page-text {
        margin: 0;
        padding: 18px 22px;
        max-width: 920px;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-bg-elev);
        font-family: var(--sa-font-mono);
        font-size: var(--sa-fs-sm);
        line-height: 1.55;
        color: var(--sa-text);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .page-empty {
        padding: 18px 0;
      }
      .page-loading {
        display: grid;
        place-items: center;
        padding: 48px 0;
      }
      .page-image {
        max-width: 920px;
      }
      .page-image img {
        display: block;
        max-width: 100%;
        height: auto;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: #fff;
      }
    `,
  ],
})
export class DocumentsViewComponent {
  private readonly store = inject(ConversationStoreService);
  private readonly api = inject(ApiService);
  private readonly pages = inject(DocumentPagesService);

  /** Asks to show a ledger entry, by id. */
  readonly jumpToEntry = output<string>();

  private readonly selectedId = signal<string | null>(null);
  readonly page = signal(1);
  readonly mode = signal<"text" | "image">("text");
  readonly onlyGiven = signal(false);
  /** Address of the picture that failed to load, to stop asking for it. */
  readonly imageFailedUrl = signal<string | null>(null);

  readonly selected = computed<AttachedDocument | null>(() => {
    const documents = this.store.documents();
    return documents.find((doc) => doc._id === this.selectedId()) ?? documents[0] ?? null;
  });

  private readonly coverage = computed<DocumentCoverage>(() => {
    const doc = this.selected();
    return (doc && this.store.documentCoverage().get(doc._id)) || EMPTY_COVERAGE;
  });

  readonly rows = computed<DocumentRow[]>(() => {
    const coverage = this.store.documentCoverage();
    return this.store.documents().map((doc) => {
      const covered = coverage.get(doc._id) ?? EMPTY_COVERAGE;
      const hasPages = doc.kind !== "data" && doc.pageCount > 0;
      return {
        doc,
        icon: documentIcon(doc.kind),
        meta: `${formatBytes(doc.size)} · ${documentExtent(doc)}`,
        origin: doc.attachedEntryId ? "With a follow-up" : "With the problem",
        fullPercent: hasPages ? (100 * covered.fullPages) / doc.pageCount : 0,
        excerptPercent: hasPages ? (100 * covered.excerptPages) / doc.pageCount : 0,
        coverageLabel: coverageLabel(doc, covered),
        hasPages,
      };
    });
  });

  readonly mounts = computed<MountMark[]>(() => this.coverage().mounts);

  readonly cells = computed<PageCell[]>(() => {
    const doc = this.selected();
    if (!doc) return [];
    const pages = this.coverage().pages;
    const cells: PageCell[] = [];
    for (let page = 1; page <= doc.pageCount; page++) {
      const marks = pages.get(page);
      const state = !marks ? "none" : marks.some((m) => m.kind !== "search") ? "full" : "excerpt";
      cells.push({
        page,
        state,
        title:
          state === "none"
            ? `Page ${page} — not given to a model`
            : state === "full"
              ? `Page ${page} — given to ${agentNames(marks!)}`
              : `Page ${page} — search excerpts given to ${agentNames(marks!)}`,
      });
    }
    return cells;
  });

  /** The pages a model was given, in order. */
  private readonly givenPages = computed(() =>
    [...this.coverage().pages.keys()].sort((a, b) => a - b),
  );

  readonly marks = computed<MarkLine[]>(() => {
    const seen = new Set<string>();
    const lines: MarkLine[] = [];
    for (const mark of this.coverage().pages.get(this.page()) ?? []) {
      const key = `${mark.entryId}:${mark.agent}:${mark.kind}:${mark.query ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push({
        entryId: mark.entryId,
        agent: READER_LABEL[mark.agent] ?? mark.agent,
        what: describeMark(mark),
        icon: mark.kind === "page_image" ? "eye" : mark.kind === "search" ? "search" : "file-text",
      });
    }
    return lines;
  });

  readonly canToggleMode = computed(() => {
    const doc = this.selected();
    return doc?.kind === "pdf" && doc.hasTextLayer;
  });

  /** The stored text of the page shown; `undefined` while it is being fetched. */
  readonly pageText = computed<string | undefined>(() => {
    const doc = this.selected();
    return doc ? this.pages.text(doc._id, this.page()) : undefined;
  });

  readonly pageFailed = computed(() => {
    const doc = this.selected();
    return doc ? this.pages.failed(doc._id, this.page()) : false;
  });

  readonly imageUrl = computed(() => {
    const doc = this.selected();
    const conversationId = this.store.selectedConversationId();
    if (!doc || !conversationId) return "";
    return this.api.documentPageImageUrl(conversationId, doc._id, this.page());
  });

  constructor() {
    // A document, and possibly a page, asked for from elsewhere in the
    // application: a chip under a message, or an entry's artifacts.
    effect(() => {
      const focus = this.store.documentFocus();
      if (!focus) return;
      untracked(() => {
        this.select(focus.documentId, focus.page);
        this.store.documentFocus.set(null);
      });
    });

    // Fetch the text of the page shown.
    effect(() => {
      const doc = this.selected();
      const page = this.page();
      const conversationId = this.store.selectedConversationId();
      if (!doc || !conversationId || this.mode() !== "text") return;
      if (doc.kind === "data" || doc.kind === "image") return;
      untracked(() => this.pages.ensure(conversationId, doc._id, page, page));
    });
  }

  select(documentId: string, page?: number): void {
    const doc = this.store.documents().find((d) => d._id === documentId);
    if (!doc) return;
    const changed = this.selected()?._id !== doc._id;
    this.selectedId.set(doc._id);
    if (changed) {
      this.onlyGiven.set(false);
      this.mode.set(doc.kind === "image" || (doc.kind === "pdf" && !doc.hasTextLayer) ? "image" : "text");
    }
    if (page !== undefined || changed) {
      this.page.set(clamp(page ?? 1, 1, Math.max(1, doc.pageCount)));
    }
  }

  goTo(page: number): void {
    const doc = this.selected();
    if (!doc) return;
    this.page.set(clamp(page, 1, Math.max(1, doc.pageCount)));
  }

  setOnlyGiven(value: boolean): void {
    this.onlyGiven.set(value);
    if (!value) return;
    const given = this.givenPages();
    // Move to the nearest page a model was given, if the current one was not.
    if (given.length > 0 && !given.includes(this.page())) {
      this.page.set(given.find((p) => p > this.page()) ?? given[given.length - 1]);
    }
  }

  canStep(delta: 1 | -1): boolean {
    return this.target(delta) !== null;
  }

  step(delta: 1 | -1): void {
    const target = this.target(delta);
    if (target !== null) this.page.set(target);
  }

  /** The page one step away, among all pages or among those given to a model. */
  private target(delta: 1 | -1): number | null {
    const doc = this.selected();
    if (!doc) return null;
    const current = this.page();
    if (this.onlyGiven()) {
      const given = this.givenPages();
      const next =
        delta > 0 ? given.find((p) => p > current) : [...given].reverse().find((p) => p < current);
      return next ?? null;
    }
    const next = current + delta;
    return next >= 1 && next <= doc.pageCount ? next : null;
  }

  // --- Template helpers --------------------------------------------------

  iconOf(doc: AttachedDocument): string {
    return documentIcon(doc.kind);
  }

  size(doc: AttachedDocument): string {
    return formatBytes(doc.size);
  }

  extent(doc: AttachedDocument): string {
    return documentExtent(doc);
  }

  originalUrl(doc: AttachedDocument): string {
    const conversationId = this.store.selectedConversationId();
    return conversationId ? this.api.documentOriginalUrl(conversationId, doc._id) : "";
  }

  agentLabel(mount: MountMark): string {
    return READER_LABEL[mount.agent] ?? mount.agent;
  }

  shortHash(sha256: string): string {
    return sha256.slice(0, 10);
  }

  shortId(id: string): string {
    const stripped = id.includes("_") ? id.split("_").slice(1).join("_") : id;
    return stripped.slice(0, 8);
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function agentNames(marks: readonly PageMark[]): string {
  return [...new Set(marks.map((mark) => READER_LABEL[mark.agent] ?? mark.agent))].join(", ");
}

function describeMark(mark: PageMark): string {
  if (mark.kind === "page_image") return "viewed the page as a picture";
  if (mark.kind === "search") {
    return `was given an excerpt of it, found by the search “${mark.query ?? ""}”`;
  }
  return "was given its text";
}

function coverageLabel(doc: AttachedDocument, coverage: DocumentCoverage): string {
  const mounted =
    coverage.mounts.length > 0
      ? `given to code ${coverage.mounts.length} ${coverage.mounts.length === 1 ? "time" : "times"}`
      : "";
  if (doc.kind === "data") return mounted || "Not used by any computation";
  if (doc.kind === "image") {
    return coverage.fullPages > 0 ? "Viewed by a model" : "Not viewed by any model";
  }
  const parts: string[] = [];
  parts.push(
    coverage.fullPages === 0
      ? "No page given in full"
      : `${coverage.fullPages} of ${doc.pageCount} ${doc.pageCount === 1 ? "page" : "pages"} given in full`,
  );
  if (coverage.excerptPages > 0) parts.push(`excerpts of ${coverage.excerptPages} more`);
  if (mounted) parts.push(mounted);
  return parts.join(" · ");
}
