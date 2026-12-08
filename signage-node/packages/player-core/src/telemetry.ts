import {
  HEARTBEAT_INTERVAL_SECONDS,
  HEARTBEAT_JITTER_RATIO,
  OFFLINE_EVENT_QUEUE_MAX,
  type HeartbeatPayload,
  type EventPayload,
  type NodeState
} from '@signage/protocol';
import type { NetAdapter, DeviceInfoAdapter, StorageAdapter } from './adapters.js';
import type { ConnectionManager } from './connection.js';
import type { SignerManager } from './signer.js';

function generateUUID(): string {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export class TelemetryManager {
  private heartbeatTimer?: NodeJS.Timeout;
  private eventQueue: Array<{ id: string; payload: EventPayload; ts: number }> = [];
  private state: NodeState = 'playing';
  private currentManifestVersion = '';
  private nowPlayingItem: string | null = null;
  private startTime = Date.now();
  private errorCount = 0;

  constructor(
    private net: NetAdapter,
    private storage: StorageAdapter,
    private connection: ConnectionManager,
    private signer: SignerManager,
    private deviceInfo: DeviceInfoAdapter,
    private serverUrl: string
  ) {}

  async init() {
    // Restore event queue from storage if available
    const saved = await this.storage.getItem('offline_event_queue');
    if (saved) {
      try {
        this.eventQueue = JSON.parse(saved);
      } catch {}
    }
    this.scheduleNextHeartbeat();
  }

  setState(state: NodeState) {
    this.state = state;
  }

  setNowPlaying(itemId: string | null, manifestVersion: string) {
    this.nowPlayingItem = itemId;
    this.currentManifestVersion = manifestVersion;
  }

  incrementErrorCount(delta = 1): number {
    this.errorCount += Math.max(0, delta);
    return this.errorCount;
  }

  getErrorCount(): number {
    return this.errorCount;
  }

  resetErrorCount(): void {
    this.errorCount = 0;
  }

  async recordEvent(kind: any, detail: Record<string, any> = {}) {
    const item = {
      id: generateUUID(),
      payload: { kind, detail },
      ts: Date.now()
    };

    this.eventQueue.push(item);
    // Enforce max 1000 items (FIFO drops oldest)
    if (this.eventQueue.length > OFFLINE_EVENT_QUEUE_MAX) {
      this.eventQueue.shift();
    }

    await this.persistQueue();

    // If connected, try flushing queue
    if (this.connection.isConnected()) {
      await this.flushQueue();
    }
  }

  private async persistQueue() {
    await this.storage.setItem('offline_event_queue', JSON.stringify(this.eventQueue));
  }

  private scheduleNextHeartbeat() {
    // 30s ±10% jitter
    const jitter = 1 + (Math.random() * 2 - 1) * HEARTBEAT_JITTER_RATIO;
    const intervalMs = HEARTBEAT_INTERVAL_SECONDS * jitter * 1000;

    this.heartbeatTimer = setTimeout(async () => {
      await this.sendHeartbeat();
      this.scheduleNextHeartbeat();
    }, intervalMs);
  }

  async sendHeartbeat() {
    const freeBytes = await this.deviceInfo.getFreeBytes();
    const cpu = await this.deviceInfo.getCpuUsage();
    const mem = await this.deviceInfo.getMemoryUsage();

    const payload: HeartbeatPayload = {
      state: this.state,
      manifest_version: this.currentManifestVersion,
      app_version: this.deviceInfo.getAppVersion(),
      now_playing: this.nowPlayingItem,
      free_bytes: freeBytes,
      cpu,
      mem,
      error_count: this.errorCount,
      mode: this.deviceInfo.getMode(),
      uptime_s: Math.floor((Date.now() - this.startTime) / 1000)
    };

    if (this.connection.isConnected() && this.connection.getMode() === 'ws') {
      this.connection.sendWsMessage('heartbeat', payload);
    } else {
      // POST fallback via REST with Idempotency-Key
      try {
        const bodyStr = JSON.stringify(payload);
        const path = '/api/v1/player/status';
        const headers = await this.signer.buildSignedRestHeaders('POST', path, bodyStr);
        headers['Content-Type'] = 'application/json';
        headers['Idempotency-Key'] = `hb-${Date.now()}`;

        await this.net.fetch(`${this.serverUrl}${path}`, {
          method: 'POST',
          headers,
          body: bodyStr
        });
      } catch {}
    }

    await this.flushQueue();
  }

  private async flushQueue() {
    if (this.eventQueue.length === 0) return;

    const itemsToSend = [...this.eventQueue];
    for (const item of itemsToSend) {
      try {
        if (this.connection.isConnected() && this.connection.getMode() === 'ws') {
          this.connection.sendWsMessage('event', item.payload);
        } else {
          const bodyStr = JSON.stringify(item.payload);
          const path = '/api/v1/player/events';
          const headers = await this.signer.buildSignedRestHeaders('POST', path, bodyStr);
          headers['Content-Type'] = 'application/json';
          headers['Idempotency-Key'] = item.id;

          const res = await this.net.fetch(`${this.serverUrl}${path}`, {
            method: 'POST',
            headers,
            body: bodyStr
          });
          if (res.status !== 200) break;
        }

        // Remove sent event
        const idx = this.eventQueue.findIndex((e) => e.id === item.id);
        if (idx !== -1) this.eventQueue.splice(idx, 1);
      } catch {
        break; // Stop flushing if connection error
      }
    }

    await this.persistQueue();
  }

  stop() {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
  }
}
