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
import { redactNodeSecrets } from './redaction.js';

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

  private hasHostEventQueue(): boolean {
    return (
      typeof this.storage.enqueueEvent === 'function' &&
      typeof this.storage.listQueuedEvents === 'function' &&
      typeof this.storage.ackQueuedEvents === 'function'
    );
  }

  async init() {
    // N1-7: Pulihkan antrean event dari host JSONL (`events/queue.jsonl`) bila tersedia, atau KV storage
    if (this.hasHostEventQueue()) {
      try {
        const hostItems = await this.storage.listQueuedEvents!();
        this.eventQueue = hostItems.map((x) => ({
          id: x.id,
          payload: x.payload as EventPayload,
          ts: x.ts
        }));
      } catch {
        this.eventQueue = [];
      }
    } else {
      const saved = await this.storage.getItem('offline_event_queue');
      if (saved) {
        try {
          this.eventQueue = JSON.parse(saved);
        } catch {}
      }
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
    const safeDetail = redactNodeSecrets(detail ?? {});
    const item = {
      id: generateUUID(),
      payload: { kind, detail: safeDetail },
      ts: Date.now()
    };

    this.eventQueue.push(item);
    // Enforce max 1000 items (FIFO drops oldest)
    if (this.eventQueue.length > OFFLINE_EVENT_QUEUE_MAX) {
      this.eventQueue.shift();
    }

    if (this.hasHostEventQueue()) {
      await this.storage.enqueueEvent!(item);
    } else {
      await this.persistQueue();
    }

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
    const tempC =
      typeof this.deviceInfo.getTemperatureC === 'function'
        ? await this.deviceInfo.getTemperatureC().catch(() => null)
        : null;
    const uptimeS =
      typeof this.deviceInfo.getSystemUptimeSeconds === 'function'
        ? await this.deviceInfo
            .getSystemUptimeSeconds()
            .catch(() => Math.floor((Date.now() - this.startTime) / 1000))
        : Math.floor((Date.now() - this.startTime) / 1000);

    const payload: HeartbeatPayload & { temp_c?: number | null } = {
      state: this.state,
      manifest_version: this.currentManifestVersion,
      app_version: this.deviceInfo.getAppVersion(),
      now_playing: this.nowPlayingItem,
      free_bytes: freeBytes,
      cpu,
      mem,
      error_count: this.errorCount,
      mode: this.deviceInfo.getMode(),
      uptime_s: uptimeS,
      ...(tempC !== null && tempC !== undefined ? { temp_c: tempC } : {})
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
    if (this.hasHostEventQueue() && this.eventQueue.length === 0) {
      try {
        const hostItems = await this.storage.listQueuedEvents!();
        this.eventQueue = hostItems.map((x) => ({
          id: x.id,
          payload: x.payload as EventPayload,
          ts: x.ts
        }));
      } catch {
        // abaikan
      }
    }
    if (this.eventQueue.length === 0) return;

    const itemsToSend = [...this.eventQueue];
    const ackedIds: string[] = [];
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
        ackedIds.push(item.id);
        const idx = this.eventQueue.findIndex((e) => e.id === item.id);
        if (idx !== -1) this.eventQueue.splice(idx, 1);
      } catch {
        break; // Stop flushing if connection error
      }
    }

    if (this.hasHostEventQueue()) {
      if (ackedIds.length > 0) {
        await this.storage.ackQueuedEvents!(ackedIds);
      }
    } else {
      await this.persistQueue();
    }
  }

  stop() {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
  }
}
