import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  ViewChild,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from "@angular/core";
import { FormsModule } from "@angular/forms";

import { ReasoningSpeed } from "../../core/api/dto";
import { DraftStoreService } from "../../core/state/draft-store.service";
import { AttachmentPickerComponent } from "../../shared/attachment-picker.component";
import { IconComponent } from "../../shared/icon.component";

/** What the composer sends: the text, and the uploads attached to it. */
export interface ComposerMessage {
  content: string;
  documentIds: string[];
}

@Component({
  selector: "sa-composer",
  standalone: true,
  imports: [FormsModule, IconComponent, AttachmentPickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<form class="composer" (submit)="$event.preventDefault(); onSubmit()">
    <div
      class="wrap"
      [class.disabled]="archived()"
      [class.drag-over]="dragOver()"
      (dragover)="onDragOver($event)"
      (dragleave)="onDragLeave($event)"
      (drop)="onDrop($event)"
    >
      <sa-attachment-picker
        layout="chips"
        [disabled]="archived()"
      />
      <div class="row">
      <textarea
        #textarea
        rows="1"
        [ngModel]="text()"
        (ngModelChange)="onTextChange($event)"
        name="content"
        [disabled]="archived()"
        [placeholder]="placeholder()"
        (input)="autoGrow()"
        (keydown)="onKeyDown($event)"
      ></textarea>
      <div class="actions">
        <button
          type="button"
          class="attach-btn"
          [disabled]="archived()"
          (click)="picker().open()"
          title="Attach documents (or drop files here)"
          aria-label="Attach documents"
        >
          <sa-icon name="paperclip" [size]="14" [strokeWidth]="2" />
        </button>
        <div class="tools">
          <button
            type="button"
            class="tools-btn"
            [class.active]="toolsOpen()"
            [class.on]="anyToolOn()"
            [disabled]="archived()"
            [attr.aria-pressed]="toolsOpen()"
            (click)="toggleTools()"
            title="Additional tools"
            aria-label="Additional tools"
          >
            <sa-icon name="sliders-horizontal" [size]="13" [strokeWidth]="2" />
            <span class="tools-label">Tools</span>
            @if (anyToolOn()) {
              <span class="tools-dot" aria-hidden="true"></span>
            }
          </button>

          @if (toolsOpen()) {
            <div class="tools-pop" role="dialog" aria-label="Additional tools">
              <div class="tools-pop-title">Additional tools</div>
              <button
                type="button"
                class="tool-row"
                role="switch"
                [attr.aria-checked]="cyAnalyst()"
                (click)="toggleCyAnalyst()"
              >
                <span class="tool-icon"><sa-icon name="shapes" [size]="15" /></span>
                <span class="tool-text">
                  <span class="tool-name">Calabi-Yau Analyst</span>
                  <span class="tool-desc">
                    CYTools-backed analysis of Calabi-Yau manifolds (polytopes,
                    Hodge numbers, intersection numbers, cones).
                  </span>
                </span>
                <span class="switch" [class.on]="cyAnalyst()" aria-hidden="true">
                  <span class="knob"></span>
                </span>
              </button>
              <button
                type="button"
                class="tool-row"
                role="switch"
                [attr.aria-checked]="referenceSeeker()"
                (click)="toggleReferenceSeeker()"
              >
                <span class="tool-icon"><sa-icon name="globe" [size]="15" /></span>
                <span class="tool-text">
                  <span class="tool-name">Reference Seeker</span>
                  <span class="tool-desc">
                    Searches the web for references and sources; reports
                    findings with citations.
                  </span>
                </span>
                <span class="switch" [class.on]="referenceSeeker()" aria-hidden="true">
                  <span class="knob"></span>
                </span>
              </button>
            </div>
          }
        </div>
        <button
          type="button"
          class="speed"
          [class.is-fast]="reasoningSpeed() === 'fast'"
          [disabled]="archived()"
          (click)="toggleSpeed()"
          [attr.aria-label]="speedAriaLabel()"
          [title]="speedTitle()"
        >
          <sa-icon [name]="speedIcon()" [size]="13" [strokeWidth]="2" />
          <span class="speed-label">{{ speedLabel() }}</span>
        </button>
        <span class="hint">⌘⏎</span>
        @if (running() && !canSend()) {
          <button
            type="button"
            class="control pause"
            [disabled]="archived()"
            (click)="onPauseClick()"
            title="Pause solver"
            aria-label="Pause solver"
          >
            <sa-icon name="pause" [size]="14" [strokeWidth]="2.2" />
          </button>
        } @else if (paused() && !canSend()) {
          <button
            type="button"
            class="control resume"
            [disabled]="archived()"
            (click)="onResumeClick()"
            title="Resume solver"
            aria-label="Resume solver"
          >
            <sa-icon name="play" [size]="14" [strokeWidth]="2.2" />
          </button>
        }
        <button
          type="submit"
          class="send"
          [disabled]="!canSend()"
          [attr.aria-label]="sendAriaLabel()"
          [title]="sendTitle()"
        >
          @if (sending()) {
            <sa-icon name="loader-2" [size]="16" />
          } @else {
            <sa-icon name="arrow-up" [size]="16" [strokeWidth]="2.2" />
          }
        </button>
      </div>
      </div>
    </div>
  </form>`,
  styleUrls: ["./composer.component.scss"],
})
export class ComposerComponent {
  /** True while the solver is actively running. */
  readonly running = input(false);
  /** True when the conversation is stopped and awaiting resume. */
  readonly paused = input(false);
  readonly archived = input(false);
  readonly reasoningSpeed = input.required<ReasoningSpeed>();
  /** Whether the Calabi-Yau Analyst tool is enabled for this conversation. */
  readonly cyAnalyst = input(false);
  /** Whether the Reference Seeker tool is enabled for this conversation. */
  readonly referenceSeeker = input(false);
  /**
   * Identifier (typically the conversation id) used to persist the draft in
   * localStorage. When null, drafts are not persisted.
   */
  readonly draftKey = input<string | null>(null);
  readonly send = output<ComposerMessage>();
  readonly pauseRequested = output<void>();
  readonly resumeRequested = output<void>();
  readonly reasoningSpeedChange = output<ReasoningSpeed>();
  readonly cyAnalystChange = output<boolean>();
  readonly referenceSeekerChange = output<boolean>();

  /** True when any opt-in tool is enabled (drives the Tools button state). */
  readonly anyToolOn = computed(() => this.cyAnalyst() || this.referenceSeeker());

  private readonly host = inject(ElementRef<HTMLElement>);
  private readonly drafts = inject(DraftStoreService);

  readonly text = signal("");
  readonly sending = signal(false);
  readonly toolsOpen = signal(false);
  readonly dragOver = signal(false);
  protected readonly picker = viewChild.required(AttachmentPickerComponent);

  private readonly storageKey = computed(() => {
    const key = this.draftKey();
    return key ? `composer.${key}` : null;
  });

  constructor() {
    // Restore the saved draft whenever the target conversation changes.
    effect(() => {
      const key = this.storageKey();
      this.text.set(key ? this.drafts.load(key) : "");
      queueMicrotask(() => this.autoGrow());
    });
    // Files picked for one conversation do not follow the user to another.
    let pickerKey: string | null | undefined;
    effect(() => {
      const key = this.storageKey();
      const picker = this.picker();
      if (pickerKey !== undefined && pickerKey !== key) untracked(() => picker.discard());
      pickerKey = key;
    });
  }

  readonly speedLabel = computed(() => (this.reasoningSpeed() === "fast" ? "Fast" : "High"));
  readonly speedIcon = computed(() => (this.reasoningSpeed() === "fast" ? "zap" : "brain"));
  readonly speedTitle = computed(() =>
    this.reasoningSpeed() === "fast"
      ? "Reasoning effort: fast. Click to switch to high."
      : "Reasoning effort: high (default). Click to switch to fast.",
  );
  readonly speedAriaLabel = computed(
    () => `Reasoning effort: ${this.speedLabel()}. Click to toggle.`,
  );

  @ViewChild("textarea", { static: true })
  textareaEl!: ElementRef<HTMLTextAreaElement>;

  readonly placeholder = computed(() => {
    if (this.archived()) return "This conversation is archived.";
    if (this.running()) {
      return "Reply now to interrupt the solver and add a follow-up (⌘/Ctrl + Enter to send)";
    }
    if (this.paused()) {
      return "Stopped. Type a follow-up and send to resume, or press play to resume as-is.";
    }
    return "Reply to the agent or refine the problem (⌘/Ctrl + Enter to send)";
  });

  readonly sendTitle = computed(() => {
    if (this.picker().busy()) return "Wait for the documents to finish uploading";
    if (this.picker().hasFailed()) return "Remove the documents that were refused first";
    if (this.running()) return "Pause and send follow-up";
    if (this.paused()) return "Send follow-up and resume";
    return "Send";
  });

  readonly sendAriaLabel = computed(() => this.sendTitle());

  canSend(): boolean {
    return !this.archived() && this.text().trim().length > 0 && !this.picker().blocking();
  }

  onTextChange(value: string): void {
    this.text.set(value);
    const key = this.storageKey();
    if (key) this.drafts.save(key, value);
  }

  autoGrow(): void {
    const el = this.textareaEl.nativeElement;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 220) + "px";
  }

  onKeyDown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      this.onSubmit();
    }
  }

  onSubmit(): void {
    if (!this.canSend()) return;
    const value = this.text().trim();
    const documentIds = this.picker().documentIds();
    // The uploads now go with the message: they must not be withdrawn.
    this.picker().markSent();
    this.send.emit({ content: value, documentIds });
    this.text.set("");
    const key = this.storageKey();
    if (key) this.drafts.clear(key);
    queueMicrotask(() => {
      const el = this.textareaEl.nativeElement;
      el.style.height = "auto";
      el.focus();
    });
  }

  onPauseClick(): void {
    if (this.archived()) return;
    this.pauseRequested.emit();
  }

  onResumeClick(): void {
    if (this.archived()) return;
    this.resumeRequested.emit();
  }

  onDragOver(event: DragEvent): void {
    if (this.archived() || !carriesFiles(event)) return;
    event.preventDefault();
    this.dragOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    const wrap = event.currentTarget as HTMLElement;
    if (!wrap.contains(event.relatedTarget as Node | null)) this.dragOver.set(false);
  }

  onDrop(event: DragEvent): void {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    this.dragOver.set(false);
    if (this.archived()) return;
    this.picker().addFiles(event.dataTransfer?.files);
  }

  toggleSpeed(): void {
    if (this.archived()) return;
    this.reasoningSpeedChange.emit(this.reasoningSpeed() === "fast" ? "high" : "fast");
  }

  toggleTools(): void {
    if (this.archived()) return;
    this.toolsOpen.update((v) => !v);
  }

  toggleCyAnalyst(): void {
    if (this.archived()) return;
    this.cyAnalystChange.emit(!this.cyAnalyst());
  }

  toggleReferenceSeeker(): void {
    if (this.archived()) return;
    this.referenceSeekerChange.emit(!this.referenceSeeker());
  }

  @HostListener("document:click", ["$event"])
  onDocumentClick(event: MouseEvent): void {
    if (!this.toolsOpen()) return;
    if (!this.host.nativeElement.contains(event.target as Node)) {
      this.toolsOpen.set(false);
    }
  }

  @HostListener("document:keydown.escape")
  onEscape(): void {
    if (this.toolsOpen()) this.toolsOpen.set(false);
  }
}

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}
