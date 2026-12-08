import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync
} from 'node:fs';
import { join } from 'node:path';
import { ensureSecureDir, writeAtomicSecureFile } from './storage.js';

export const DEFAULT_MAX_EVENT_QUEUE = 1000;

export interface QueuedEventItem {
  id: string;
  payload: {
    kind: string;
    detail: Record<string, any>;
  };
  ts: number;
}

/**
 * N1-7 / ND-18: Antrean event persisten dalam format JSONL (`events/queue.jsonl`, izin `0600`):
 * - Maksimal 1000 entri, FIFO (membuang entri tertua bila penuh)
 * - Idempoten berdasarkan `id` (mencegah duplikasi saat enqueue ulang)
 * - Tahan `kill -9`: baris terpotong korup di akhir berkas diabaikan aman saat pemulihan.
 */
export class HostEventQueue {
  public readonly eventsDir: string;
  public readonly queuePath: string;
  private items: QueuedEventItem[] = [];
  private idSet = new Set<string>();

  constructor(
    stateDir: string,
    private readonly maxItems = DEFAULT_MAX_EVENT_QUEUE
  ) {
    this.eventsDir = join(stateDir, 'events');
    ensureSecureDir(this.eventsDir);
    this.queuePath = join(this.eventsDir, 'queue.jsonl');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    this.items = [];
    this.idSet.clear();
    if (!existsSync(this.queuePath)) return;

    const raw = readFileSync(this.queuePath, 'utf8');
    let hadCorruptLine = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as QueuedEventItem;
        if (
          parsed &&
          typeof parsed.id === 'string' &&
          parsed.id.length > 0 &&
          parsed.payload &&
          typeof parsed.payload.kind === 'string' &&
          !this.idSet.has(parsed.id)
        ) {
          this.items.push(parsed);
          this.idSet.add(parsed.id);
        } else {
          hadCorruptLine = true;
        }
      } catch {
        // Baris terakhir terpotong akibat kill -9 / mati listrik -> abaikan aman
        hadCorruptLine = true;
      }
    }

    if (this.items.length > this.maxItems) {
      this.items = this.items.slice(this.items.length - this.maxItems);
      this.idSet = new Set(this.items.map((x) => x.id));
      hadCorruptLine = true;
    }

    if (hadCorruptLine) {
      this.rewriteAtomic();
    }
  }

  private rewriteAtomic(): void {
    const content =
      this.items.length > 0 ? `${this.items.map((x) => JSON.stringify(x)).join('\n')}\n` : '';
    writeAtomicSecureFile(this.queuePath, content, { backup: false });
  }

  private appendSingleLine(item: QueuedEventItem): void {
    ensureSecureDir(this.eventsDir);
    const line = `${JSON.stringify(item)}\n`;
    const fd = openSync(this.queuePath, 'a', 0o600);
    try {
      writeSync(fd, line, undefined, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(this.queuePath, 0o600);
    } catch {
      // ignore
    }
  }

  public enqueue(item: QueuedEventItem): boolean {
    if (!item || typeof item.id !== 'string' || !item.id || !item.payload) {
      throw new Error('Event item harus memuat id dan payload');
    }
    if (this.idSet.has(item.id)) {
      return false; // idempoten: sudah ada
    }

    this.items.push(item);
    this.idSet.add(item.id);

    if (this.items.length > this.maxItems) {
      while (this.items.length > this.maxItems) {
        const evicted = this.items.shift();
        if (evicted) this.idSet.delete(evicted.id);
      }
      this.rewriteAtomic();
    } else {
      this.appendSingleLine(item);
    }
    return true;
  }

  public list(): QueuedEventItem[] {
    return this.items.map((x) => ({ ...x }));
  }

  public size(): number {
    return this.items.length;
  }

  public ack(ids: string[]): number {
    if (!Array.isArray(ids) || ids.length === 0) return this.items.length;
    const toRemove = new Set(ids.map(String));
    const before = this.items.length;
    this.items = this.items.filter((item) => !toRemove.has(item.id));
    if (this.items.length !== before) {
      this.idSet = new Set(this.items.map((x) => x.id));
      this.rewriteAtomic();
    }
    return this.items.length;
  }
}
