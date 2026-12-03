import {
  WS_SUBPROTOCOL,
  WS_RECONNECT_LONG_INTERVAL_SECONDS,
  BACKOFF_INITIAL_SECONDS,
  BACKOFF_MAX_SECONDS,
  BACKOFF_JITTER_RATIO,
  type WsEnvelope,
  type HelloPayload,
  type CommandPayload
} from '@signage/protocol';
import type { NetAdapter, DeviceInfoAdapter } from './adapters.js';
import type { ClockManager } from './clock.js';
import type { SignerManager } from './signer.js';

export type TransportMode = 'ws' | 'sse' | 'polling';

export interface ConnectionEvents {
  onWelcome?: (payload: any) => void;
  onManifestChanged?: (manifestVersion: string) => void;
  onCommand?: (payload: CommandPayload) => void;
  onStateChange?: (mode: TransportMode, connected: boolean) => void;
  onServerTimeSync?: (serverTimeMs: number) => void;
  onBye?: (reason: string) => void;
}

export class ConnectionManager {
  private mode: TransportMode = 'ws';
  private ws: any = null;
  private wsFailures = 0;
  private backoffSec = BACKOFF_INITIAL_SECONDS;
  private reconnectTimer: any = null;
  private periodicWsRetryTimer: any = null;
  private pollingTimer: any = null;
  private connected = false;
  private stopped = false;

  constructor(
    private net: NetAdapter,
    private clock: ClockManager,
    private signer: SignerManager,
    private deviceInfo: DeviceInfoAdapter,
    private serverUrl: string,
    private deviceId: string,
    private events: ConnectionEvents = {}
  ) {}

  start() {
    this.stopped = false;
    this.connectWs();

    // Retry WS periodically if in polling mode or disconnected
    this.periodicWsRetryTimer = setInterval(() => {
      if (this.stopped) return;
      if (!this.connected || this.mode !== 'ws') {
        this.tryRestoreWs();
      }
    }, 15000);
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.periodicWsRetryTimer) {
      clearInterval(this.periodicWsRetryTimer);
      this.periodicWsRetryTimer = null;
    }
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.onopen = null;
        socket.onclose = null;
        socket.onerror = null;
        socket.onmessage = null;
        if (socket.readyState === 0 /* CONNECTING */) {
          socket.onopen = () => {
            try { socket.close(); } catch {}
          };
        } else if (socket.readyState === 1 /* OPEN */) {
          socket.close();
        }
      } catch {}
    }
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getMode(): TransportMode {
    return this.mode;
  }

  private connectWs() {
    if (this.stopped) return;
    const wsUrl = this.serverUrl.replace(/^http/, 'ws') + '/ws/player';
    try {
      this.ws = this.net.createWebSocket(wsUrl, WS_SUBPROTOCOL);
    } catch {
      this.handleWsFailure();
      return;
    }

    this.ws.onopen = async () => {
      if (this.stopped) {
        try { this.ws?.close(); } catch {}
        return;
      }
      this.connected = true;
      this.mode = 'ws';
      this.wsFailures = 0;
      this.backoffSec = BACKOFF_INITIAL_SECONDS;
      if (this.pollingTimer) {
        clearInterval(this.pollingTimer);
        this.pollingTimer = null;
      }
      this.events.onStateChange?.('ws', true);

      // Immediately send `hello` within 5s requirement
      await this.sendHello();
    };

    this.ws.onmessage = (event: any) => {
      if (this.stopped) return;
      try {
        const envelope: WsEnvelope = JSON.parse(event.data.toString());
        this.handleWsMessage(envelope);
      } catch {}
    };

    this.ws.onclose = () => {
      if (this.stopped) return;
      this.connected = false;
      this.events.onStateChange?.(this.mode, false);
      this.handleWsFailure();
    };

    this.ws.onerror = () => {
      if (this.stopped) return;
      this.connected = false;
    };
  }

  private async sendHello() {
    // Q-01: Satuan kanonik hello.ts adalah detik epoch (selaras dengan X-Ts)
    const tsSec = this.clock.getCorrectedTimeSec();
    const nowMs = this.clock.getCorrectedTimeMs();
    const nonce = `hello-nonce-${nowMs}-${Math.random().toString(36).slice(2, 10)}`;
    const stringToSign = `${this.deviceId}\n${tsSec}\n${nonce}`;
    const sig = await this.signer['keyStore'].signP1363(stringToSign);

    const helloPayload: HelloPayload = {
      device_id: this.deviceId,
      ts: tsSec,
      nonce,
      sig,
      player_version: this.deviceInfo.getAppVersion(),
      platform: this.deviceInfo.getPlatform(),
      mode: this.deviceInfo.getMode(),
      capabilities: this.deviceInfo.getCapabilities()
    };

    const envelope: WsEnvelope<HelloPayload> = {
      v: 1,
      t: 'hello',
      id: `msg-${nowMs}`,
      ts: nowMs,
      p: helloPayload
    };

    this.ws.send(JSON.stringify(envelope));
  }

  private handleWsMessage(envelope: WsEnvelope) {
    const { t, p, id } = envelope;

    if (t === 'welcome') {
      this.events.onWelcome?.(p);
    } else if (t === 'manifest_changed' || t === 'manifest.changed') {
      this.events.onManifestChanged?.(p?.version);
      // Reply ack
      this.sendWsMessage('ack', { server_time: this.clock.getCorrectedTimeMs() }, id);
    } else if (t === 'cmd' || t.startsWith('cmd.')) {
      if (p?.key && p.key.kid) {
        this.signer.setServerSigningKeys([p.key]);
      }
      const { key, ...cleanPayload } = p || {};
      const cmdPayload = { ...cleanPayload, cmd: cleanPayload.cmd || t };
      // Check signature before passing to handler
      if (this.signer.verifyServerCommand(cmdPayload)) {
        this.events.onCommand?.(cmdPayload);
        // Reply ack
        this.sendWsMessage('ack', { server_time: this.clock.getCorrectedTimeMs() }, id);
      } else {
        console.warn('Command signature verification failed for:', t);
      }
    } else if (t === 'bye') {
      const reason = typeof p?.reason === 'string' ? p.reason : 'unknown';
      this.events.onBye?.(reason);
      if (reason === 'revoked') {
        this.stop();
      }
    } else if (t === 'ack') {
      if (typeof p?.server_time === 'number' && Number.isFinite(p.server_time)) {
        this.clock.updateFromServerTime(p.server_time);
        this.events.onServerTimeSync?.(p.server_time);
      }
    }
  }

  sendWsMessage(t: string, p: any, ackId?: string) {
    if (this.ws && this.connected && !this.stopped) {
      const envelope: WsEnvelope = {
        v: 1,
        t,
        id: ackId || `msg-${Date.now()}`,
        ts: this.clock.getCorrectedTimeMs(),
        p
      };
      this.ws.send(JSON.stringify(envelope));
    }
  }

  private handleWsFailure() {
    if (this.stopped) return;
    this.wsFailures++;
    if (this.wsFailures >= 3 && this.mode === 'ws') {
      // Fallback WS -> Polling for manifest sync
      this.mode = 'polling';
      this.startPollingFallback();
    }

    // Always schedule WS reconnect with backoff, capped at 10 seconds
    const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER_RATIO;
    const delayMs = Math.min(this.backoffSec * jitter, 10) * 1000;
    this.backoffSec = Math.min(this.backoffSec * 1.5, 10);

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (this.stopped) return;
      this.connectWs();
    }, delayMs);
  }

  private startPollingFallback() {
    if (this.stopped) return;
    this.events.onStateChange?.('polling', true);
    if (this.pollingTimer) clearInterval(this.pollingTimer);

    // Poll every 30 seconds
    this.pollingTimer = setInterval(async () => {
      if (this.stopped) return;
      this.events.onManifestChanged?.('polling_check');
    }, 30000);
  }

  private tryRestoreWs() {
    if (this.stopped) return;
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
    this.mode = 'ws';
    this.wsFailures = 0;
    this.connectWs();
  }
}
