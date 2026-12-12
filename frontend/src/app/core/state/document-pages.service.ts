import { Injectable, inject, signal } from "@angular/core";

import { ApiService } from "../api/api.service";

/** Pages asked for in one request; the server returns at most this many. */
const CHUNK = 25;

/** Pages kept before the cache is emptied. */
const MAX_CACHED_PAGES = 1500;

/**
 * The text of the pages of the attached documents, as the server stores it
 * and as the models are given it. Fetched when first shown and kept, since a
 * stored page never changes.
 */
@Injectable({ providedIn: "root" })
export class DocumentPagesService {
  private readonly api = inject(ApiService);

  /** Text by `documentId:page`. */
  private readonly texts = signal<ReadonlyMap<string, string>>(new Map());
  /** Chunks that could not be fetched, by `documentId:firstPage`. */
  private readonly failures = signal<ReadonlySet<string>>(new Set());
  /** Chunks being fetched. */
  private readonly pending = new Set<string>();

  /** The text of a page, or `undefined` while it is not there yet. Reactive. */
  text(documentId: string, page: number): string | undefined {
    return this.texts().get(`${documentId}:${page}`);
  }

  /** True when the page could not be fetched. Reactive. */
  failed(documentId: string, page: number): boolean {
    return this.failures().has(`${documentId}:${chunkStart(page)}`);
  }

  /** Fetches pages `from`..`to` of a document, unless they are already here. */
  ensure(conversationId: string, documentId: string, from: number, to: number): void {
    const known = this.texts();
    for (let start = chunkStart(from); start <= to; start += CHUNK) {
      const end = start + CHUNK - 1;
      let missing = false;
      for (let page = Math.max(start, from); page <= Math.min(end, to); page++) {
        if (!known.has(`${documentId}:${page}`)) {
          missing = true;
          break;
        }
      }
      if (missing) this.fetchChunk(conversationId, documentId, start);
    }
  }

  private fetchChunk(conversationId: string, documentId: string, start: number): void {
    const key = `${documentId}:${start}`;
    if (this.pending.has(key)) return;
    this.pending.add(key);
    this.failures.update((set) => {
      if (!set.has(key)) return set;
      const next = new Set(set);
      next.delete(key);
      return next;
    });
    this.api.getDocumentPages(conversationId, documentId, start, start + CHUNK - 1).subscribe({
      next: (res) => {
        this.pending.delete(key);
        this.texts.update((map) => {
          const next = map.size > MAX_CACHED_PAGES ? new Map<string, string>() : new Map(map);
          for (const page of res.pages) next.set(`${documentId}:${page.page}`, page.text);
          return next;
        });
      },
      error: () => {
        this.pending.delete(key);
        this.failures.update((set) => new Set(set).add(key));
      },
    });
  }
}

function chunkStart(page: number): number {
  return Math.floor((Math.max(1, page) - 1) / CHUNK) * CHUNK + 1;
}
