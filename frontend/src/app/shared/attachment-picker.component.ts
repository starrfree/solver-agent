import { HttpErrorResponse, HttpEventType } from "@angular/common/http";
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  ViewChild,
  computed,
  inject,
  input,
  signal,
} from "@angular/core";
import { Observable, Subscription, shareReplay } from "rxjs";

import { ApiService } from "../core/api/api.service";
import { AttachedDocument, DocumentLimits } from "../core/api/dto";
import { UserService } from "../core/state/user.service";
import { formatBytes } from "../core/utils/bytes";
import { documentExtent, documentIcon } from "../core/utils/documents";
import { IconComponent } from "./icon.component";
import { SpinnerComponent } from "./spinner.component";

/** One file the user picked, from the moment it is picked. */
export interface Attachment {
  /** Identifies the chip; not the id of the document. */
  key: number;
  name: string;
  size: number;
  /**
   * `uploading` while the bytes are being sent, `converting` while the
   * server turns the file into pages, `ready` once it can be sent with a
   * message, `failed` when it was refused.
   */
  status: "uploading" | "converting" | "ready" | "failed";
  /** Share of the file sent so far, from 0 to 1. */
  progress: number;
  /** The upload, once the server has accepted it. */
  document?: AttachedDocument;
  /** Why the file was refused. */
  error?: string;
}

/** Asked once per page load: what is accepted does not change while the server runs. */
let limitsRequest: Observable<DocumentLimits> | null = null;

let nextKey = 1;

/**
 * Lets a user attach files to the message being written. A file is sent
 * to the server as soon as it is picked, and shown as a chip that follows
 * its progress. The parent reads `documentIds()` when the message is sent.
 *
 * Two layouts: `panel` shows a drop area followed by the chips; `chips`
 * shows the chips alone, for a parent that has its own button and drop area
 * and calls `open()` and `addFiles()`.
 */
@Component({
  selector: "sa-attachment-picker",
  standalone: true,
  imports: [IconComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<input
      #fileInput
      type="file"
      class="file-input"
      multiple
      [attr.accept]="accept()"
      (change)="onPicked($event)"
      tabindex="-1"
      aria-hidden="true"
    />
    @if (layout() === "panel") {
      <div
        class="drop"
        [class.over]="dragOver()"
        [class.disabled]="disabled()"
        (dragover)="onDragOver($event)"
        (dragleave)="dragOver.set(false)"
        (drop)="onDrop($event)"
      >
        <sa-icon name="upload" [size]="18" />
        <div class="drop-text">
          <span>
            Drop files here or
            <button type="button" class="browse" [disabled]="disabled()" (click)="open()">
              choose files
            </button>
          </span>
          <span class="drop-hint">{{ hint }}</span>
        </div>
      </div>
    }
    @if (attachments().length > 0) {
      <ul class="chips" aria-label="Attached documents">
        @for (item of attachments(); track item.key) {
          <li
            class="chip"
            [class.failed]="item.status === 'failed'"
            [class.ready]="item.status === 'ready'"
          >
            <span class="chip-icon">
              @if (item.status === "failed") {
                <sa-icon name="triangle-alert" [size]="14" />
              } @else if (item.status === "ready") {
                <sa-icon [name]="iconOf(item)" [size]="14" />
              } @else {
                <sa-spinner [size]="12" [label]="statusText(item)" />
              }
            </span>
            <span class="chip-text">
              <span class="chip-name" [title]="item.name">{{ item.name }}</span>
              <span class="chip-state" [attr.role]="item.status === 'failed' ? 'alert' : null">
                {{ statusText(item) }}
              </span>
            </span>
            <button
              type="button"
              class="chip-remove"
              (click)="remove(item.key)"
              [attr.aria-label]="'Remove ' + item.name"
              title="Remove"
            >
              <sa-icon name="x" [size]="13" />
            </button>
            @if (item.status === "uploading") {
              <span class="chip-bar" aria-hidden="true">
                <span class="chip-bar-fill" [style.width.%]="item.progress * 100"></span>
              </span>
            }
          </li>
        }
      </ul>
    }`,
  styles: [
    `
      :host {
        display: flex;
        flex-direction: column;
        gap: 8px;
        min-width: 0;
      }
      :host(.chips-only):not(.has-items) {
        display: none;
      }
      .file-input {
        display: none;
      }
      .drop {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 12px 14px;
        border: 1px dashed var(--sa-border-strong, var(--sa-border));
        border-radius: var(--sa-radius-md);
        background: var(--sa-bg);
        color: var(--sa-text-muted);
        transition:
          border-color var(--sa-transition-fast),
          background var(--sa-transition-fast);
      }
      .drop.over {
        border-color: var(--sa-accent);
        background: var(--sa-accent-soft);
      }
      .drop.disabled {
        opacity: 0.6;
      }
      .drop-text {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        font-size: var(--sa-fs-sm);
      }
      .drop-hint {
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-subtle);
        line-height: 1.4;
      }
      .browse {
        color: var(--sa-accent);
        font-weight: 500;
        text-decoration: underline;
        text-underline-offset: 2px;
      }
      .browse:disabled {
        cursor: not-allowed;
      }
      .chips {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .chip {
        position: relative;
        display: flex;
        align-items: center;
        gap: 8px;
        max-width: 100%;
        padding: 5px 6px 5px 9px;
        border: 1px solid var(--sa-border);
        border-radius: var(--sa-radius-md);
        background: var(--sa-bg-elev);
        overflow: hidden;
      }
      .chip.failed {
        border-color: var(--sa-danger);
        background: var(--sa-danger-soft);
      }
      .chip-icon {
        display: grid;
        place-items: center;
        width: 16px;
        flex-shrink: 0;
        color: var(--sa-text-muted);
      }
      .chip.failed .chip-icon {
        color: var(--sa-danger);
      }
      .chip-text {
        display: flex;
        flex-direction: column;
        min-width: 0;
        line-height: 1.25;
      }
      .chip-name {
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: var(--sa-fs-sm);
        font-weight: 500;
        color: var(--sa-text);
      }
      .chip-state {
        font-size: var(--sa-fs-xs);
        color: var(--sa-text-subtle);
      }
      .chip.failed .chip-state {
        max-width: 320px;
        color: var(--sa-danger);
        white-space: normal;
      }
      .chip-remove {
        display: grid;
        place-items: center;
        width: 22px;
        height: 22px;
        flex-shrink: 0;
        border-radius: var(--sa-radius-sm);
        color: var(--sa-text-muted);
      }
      .chip-remove:hover {
        background: var(--sa-surface-hover);
        color: var(--sa-text);
      }
      .chip-bar {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 2px;
        background: var(--sa-surface-active);
      }
      .chip-bar-fill {
        display: block;
        height: 100%;
        background: var(--sa-accent);
        transition: width 120ms linear;
      }
    `,
  ],
  host: {
    "[class.chips-only]": "layout() === 'chips'",
    "[class.has-items]": "attachments().length > 0",
  },
})
export class AttachmentPickerComponent implements OnDestroy {
  private readonly api = inject(ApiService);
  private readonly user = inject(UserService);

  readonly layout = input<"panel" | "chips">("panel");
  readonly disabled = input(false);

  readonly attachments = signal<Attachment[]>([]);
  readonly dragOver = signal(false);
  private readonly limits = signal<DocumentLimits | null>(null);
  private readonly uploads = new Map<number, Subscription>();

  /** Ids to send with the message: the uploads the server has accepted. */
  readonly documentIds = computed(() =>
    this.attachments()
      .filter((a) => a.status === "ready" && a.document)
      .map((a) => a.document!._id),
  );
  /** True while a file is still being sent or converted. */
  readonly busy = computed(() =>
    this.attachments().some((a) => a.status === "uploading" || a.status === "converting"),
  );
  /** True while a refused file is still listed. */
  readonly hasFailed = computed(() => this.attachments().some((a) => a.status === "failed"));
  /** True when the message must wait: a file is on its way, or was refused. */
  readonly blocking = computed(() => this.busy() || this.hasFailed());

  readonly accept = computed(() => {
    const extensions = this.limits()?.extensions;
    return extensions?.length ? extensions.map((e) => `.${e.replace(/^\./, "")}`).join(",") : null;
  });

  readonly hint = "PDF, text and LaTeX, images, data files.";

  @ViewChild("fileInput", { static: true })
  private fileInput!: ElementRef<HTMLInputElement>;

  constructor() {
    limitsRequest ??= this.api.getDocumentLimits().pipe(shareReplay(1));
    limitsRequest.subscribe({
      next: (limits) => this.limits.set(limits),
      // Without the list the server still refuses what it must.
      error: () => {
        limitsRequest = null;
      },
    });
  }

  ngOnDestroy(): void {
    this.discard();
  }

  /** Opens the file dialog. */
  open(): void {
    if (this.disabled()) return;
    this.fileInput.nativeElement.click();
  }

  /** Starts sending the given files. */
  addFiles(files: FileList | readonly File[] | null | undefined): void {
    if (!files || this.disabled()) return;
    for (const file of Array.from(files)) this.addFile(file);
  }

  /** Removes a chip; withdraws the upload if the server already has it. */
  remove(key: number): void {
    const item = this.attachments().find((a) => a.key === key);
    if (!item) return;
    this.uploads.get(key)?.unsubscribe();
    this.uploads.delete(key);
    if (item.document) this.withdraw(item.document._id);
    this.attachments.update((list) => list.filter((a) => a.key !== key));
  }

  /**
   * Empties the list after its documents were sent with a message. The
   * uploads are kept: they now belong to the conversation.
   */
  markSent(): void {
    for (const subscription of this.uploads.values()) subscription.unsubscribe();
    this.uploads.clear();
    this.attachments.set([]);
  }

  /** Empties the list and withdraws every upload in it. */
  discard(): void {
    for (const subscription of this.uploads.values()) subscription.unsubscribe();
    this.uploads.clear();
    for (const item of this.attachments()) {
      if (item.document) this.withdraw(item.document._id);
    }
    this.attachments.set([]);
  }

  // --- Template helpers ------------------------------------------------

  iconOf(item: Attachment): string {
    return item.document ? documentIcon(item.document.kind) : "file";
  }

  statusText(item: Attachment): string {
    switch (item.status) {
      case "uploading":
        return `Uploading ${Math.round(item.progress * 100)}%`;
      case "converting":
        return "Converting…";
      case "failed":
        return item.error ?? "The file was refused.";
      case "ready":
        return item.document
          ? `${formatBytes(item.size)} · ${documentExtent(item.document)}`
          : formatBytes(item.size);
    }
  }

  onPicked(event: Event): void {
    const element = event.target as HTMLInputElement;
    this.addFiles(element.files);
    // So that picking the same file again raises `change` again.
    element.value = "";
  }

  onDragOver(event: DragEvent): void {
    if (this.disabled() || !hasFiles(event)) return;
    event.preventDefault();
    this.dragOver.set(true);
  }

  onDrop(event: DragEvent): void {
    if (!hasFiles(event)) return;
    event.preventDefault();
    this.dragOver.set(false);
    this.addFiles(event.dataTransfer?.files);
  }

  // --- Internals -------------------------------------------------------

  private addFile(file: File): void {
    const key = nextKey++;
    const refusal = this.refusalFor(file);
    this.attachments.update((list) => [
      ...list,
      {
        key,
        name: file.name,
        size: file.size,
        status: refusal ? "failed" : "uploading",
        progress: 0,
        ...(refusal ? { error: refusal } : {}),
      },
    ]);
    if (refusal) return;

    const subscription = this.api.uploadDocument(file, this.user.userId()).subscribe({
      next: (event) => {
        if (event.type === HttpEventType.UploadProgress) {
          const total = event.total ?? file.size;
          const progress = total > 0 ? Math.min(1, event.loaded / total) : 1;
          this.patch(key, {
            progress,
            status: progress >= 1 ? "converting" : "uploading",
          });
        } else if (event.type === HttpEventType.Response && event.body) {
          this.patch(key, { status: "ready", progress: 1, document: event.body.document });
        }
      },
      error: (err: unknown) => {
        this.uploads.delete(key);
        this.patch(key, { status: "failed", error: uploadErrorMessage(err) });
      },
      complete: () => this.uploads.delete(key),
    });
    this.uploads.set(key, subscription);
  }

  /**
   * The reason a file can be refused without sending it, if any. The server
   * checks everything again; this only spares a pointless upload.
   */
  private refusalFor(file: File): string | null {
    const limits = this.limits();
    if (!limits) return null;
    const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
    const accepted = limits.extensions.map((e) => e.replace(/^\./, "").toLowerCase());
    if (!extension || !accepted.includes(extension)) {
      return "This type of file is not accepted.";
    }
    if (file.size === 0) return "The file is empty.";
    return null;
  }

  private patch(key: number, change: Partial<Attachment>): void {
    this.attachments.update((list) =>
      list.map((a) => (a.key === key ? { ...a, ...change } : a)),
    );
  }

  private withdraw(documentId: string): void {
    // Best effort: an upload left behind is deleted by the server after a day.
    this.api.deleteUpload(documentId, this.user.userId()).subscribe({ error: () => undefined });
  }
}

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

/** The reason given by the server, or a sentence for the cases without one. */
function uploadErrorMessage(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    const message = (err.error as { error?: { message?: unknown } } | null)?.error?.message;
    if (typeof message === "string" && message.trim() !== "") return message;
    if (err.status === 0) return "The upload was interrupted. Check the connection and try again.";
    if (err.status === 413) return "The file is too large.";
    if (err.status === 429) return "Too many requests. Try again in a minute.";
    return `The upload failed (HTTP ${err.status}).`;
  }
  return "The upload failed.";
}
