import {
  WS_SUBPROTOCOL,
  WS_RECONNECT_LONG_INTERVAL_SECONDS,
  BACKOFF_INITIAL_SECONDS,
  BACKOFF_MAX_SECONDS,
  BACKOFF_JITTER_RATIO,
  BOOT_JITTER_MAX_SECONDS,
  POLLING_INTERVAL_SECONDS,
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

export interface ConnectionOptions {
  rng?: () => number;
  bootJitterMaxSeconds?: number;
  pollingIntervalSeconds?: number;
  wsRestoreIntervalSeconds?: number;
}

/**
 * N0-4 / Kontrak §2:
 * Jadwal backoff eksponensial 1, 2, 4, 8, 16, 32, maks 60 detik dengan jitter ±20%,
 * menghormati `Retry-After` bila nilainya lebih besar dari backoff.
 */
export function computeBackoffDelayMs(
  attempt: number,
  rng: () => number = Math.random,
  retryAfterMs?: number | null
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const baseSec = Math.min(BACKOFF_INITIAL_SECONDS * 2 ** safeAttempt, BACKOFF_MAX_SECONDS);
  const clampedRng = Math.min(1, Math.max(0, rng()));
  const jitterFactor = 1 + (clampedRng * 2 - 1) * BACKOFF_JITTER_RATIO;
  const jitteredMs = Math.round(baseSec * jitterFactor * 1000);
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(jitteredMs, Math.round(retryAfterMs));
  }
  return jitteredMs;
}

/**
 * N0-4 / ARCHITECTURE §8:
 * Jitter awal acak 0–15 detik saat boot agar armada node tidak menyerbu server serentak.
 */
export function computeInitialBootJitterMs(
  rng: () => number = Math.random,
  maxSeconds: number = BOOT_JITTER_MAX_SECONDS
): number {
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) return 0;
  const clampedRng = Math.min(1, Math.max(0, rng()));
  return Math.round(clampedRng * maxSeconds * 1000);
}

/**
 * N0-4 / Kontrak §3:
 * Parser header `Retry-After` (delta detik atau tanggal HTTP RFC 9110) ke milidetik.
 */
export function parseRetryAfterMs(
  headerValue: string | number | undefined | null,
  nowMs: number = Date.now()
): number | null {
  if (headerValue === undefined || headerValue === null) return null;
  if (typeof headerValue === 'number') {
    return Number.isFinite(headerValue) && headerValue > 0 ? Math.round(headerValue * 1000) : null;
  }
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const sec = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(sec) && sec > 0 ? sec * 1000 : null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  const delta = targetMs - nowMs;
  return delta > 0 ? delta : null;
}

function unrefTimer(timer: any) {
  if (typeof timer?.unref === 'function') {
    timer.unref();
  }
}

export class ConnectionManager {
  private mode: TransportMode = 'ws';
  private ws: any = null;
  private wsFailures = 0;
  private reconnectAttempt = 0;
  private bootTimer: any = null;
  private reconnectTimer: any = null;
  private periodicWsRetryTimer: any = null;
  private pollingTimer: any = null;
  private retryAfterUntilMs = 0;
  private connected = false;
  private stopped = false;
  private sessionId: string | null = null;
  private outgoingSeq = 0;

  private readonly rng: () => number;
  private readonly bootJitterMaxSeconds: number;
  private readonly pollingIntervalMs: number;
  private readonly wsRestoreIntervalMs: number;

  constructor(
    private net: NetAdapter,
    private clock: ClockManager,
    private signer: SignerManager,
    private deviceInfo: DeviceInfoAdapter,
    private serverUrl: string,
    private deviceId: string,
    private events: ConnectionEvents = {},
    options: ConnectionOptions = {}
  ) {
    this.rng = options.rng ?? Math.random;
    this.bootJitterMaxSeconds = options.bootJitterMaxSeconds ?? BOOT_JITTER_MAX_SECONDS;
    this.pollingIntervalMs = (options.pollingIntervalSeconds ?? POLLING_INTERVAL_SECONDS) * 1000;
    this.wsRestoreIntervalMs =
      (options.wsRestoreIntervalSeconds ?? WS_RECONNECT_LONG_INTERVAL_SECONDS) * 1000;
  }

  start() {
    this.stopped = false;
    this.clearBootTimer();

    const bootDelayMs = computeInitialBootJitterMs(this.rng, this.bootJitterMaxSeconds);
    if (bootDelayMs <= 0) {
      this.connectWs();
    } else {
      this.bootTimer = setTimeout(() => {
        this.bootTimer = null;
        if (this.stopped) return;
        this.connectWs();
      }, bootDelayMs);
      unrefTimer(this.bootTimer);
    }
  }

  stop() {
    this.stopped = true;
    this.clearBootTimer();
    this.clearReconnectTimer();
    this.clearPeriodicWsRetryTimer();
    this.clearPollingTimer();
    this.closeExistingSocket();
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getMode(): TransportMode {
    return this.mode;
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * Terapkan penundaan `Retry-After` dari server agar reconnect/polling tidak melanggar batas laju.
   */
  applyRetryAfterMs(delayMs: number) {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const until = Date.now() + Math.round(delayMs);
    if (until > this.retryAfterUntilMs) {
      this.retryAfterUntilMs = until;
    }
    if (this.reconnectTimer && !this.stopped) {
      this.clearReconnectTimer();
      const waitMs = Math.max(0, this.retryAfterUntilMs - Date.now());
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (this.stopped) return;
        this.connectWs();
      }, waitMs);
      unrefTimer(this.reconnectTimer);
    }
  }

  notifyRetryAfter(headerValue: string | number | undefined | null) {
    const ms = parseRetryAfterMs(headerValue);
    if (ms !== null) {
      this.applyRetryAfterMs(ms);
    }
  }

  /**
   * Tutup soket lama dengan bersih dan segera buka soket WebSocket baru.
   */
  reconnectNow() {
    if (this.stopped) return;
    this.clearBootTimer();
    this.clearReconnectTimer();
    this.connectWs();
  }

  private clearBootTimer() {
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearPeriodicWsRetryTimer() {
    if (this.periodicWsRetryTimer) {
      clearInterval(this.periodicWsRetryTimer);
      this.periodicWsRetryTimer = null;
    }
  }

  private clearPollingTimer() {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
    }
  }

  /**
   * N0-4: Selalu tutup & lepaskan listener soket lama sebelum membuat soket baru.
   */
  private closeExistingSocket() {
    if (!this.ws) return;
    const socket = this.ws;
    this.ws = null;
    try {
      socket.onopen = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.onmessage = null;
      if (socket.readyState === 0 /* CONNECTING */) {
        socket.onopen = () => {
          try {
            socket.close();
          } catch {}
        };
        try {
          socket.close();
        } catch {}
      } else if (socket.readyState === 1 /* OPEN */) {
        socket.close();
      }
    } catch {}
  }

  private connectWs() {
    if (this.stopped) return;

    // Tutup soket lama sebelum membuka soket baru (N0-4)
    this.closeExistingSocket();
    this.sessionId = null;
    this.outgoingSeq = 0;

    const wsUrl = this.serverUrl.replace(/^http/, 'ws') + '/ws/player';
    let socket: any;
    try {
      socket = this.net.createWebSocket(wsUrl, WS_SUBPROTOCOL);
    } catch {
      this.handleWsFailure();
      return;
    }
    this.ws = socket;

    socket.onopen = async () => {
      if (this.stopped || this.ws !== socket) {
        try {
          socket.close();
        } catch {}
        return;
      }
      this.connected = true;
      this.mode = 'ws';
      this.wsFailures = 0;
      this.reconnectAttempt = 0;
      this.clearPollingTimer();
      this.clearPeriodicWsRetryTimer();
      this.events.onStateChange?.('ws', true);

      // Immediately send `hello` within 5s requirement
      await this.sendHello(socket);
    };

    socket.onmessage = (event: any) => {
      if (this.stopped || this.ws !== socket) return;
      try {
        const envelope: WsEnvelope = JSON.parse(event.data.toString());
        this.handleWsMessage(envelope);
      } catch {}
    };

    socket.onclose = (ev: any) => {
      if (this.stopped || this.ws !== socket) return;
      const code = ev?.code;
      const reason = ev?.reason;
      if (code && code !== 1000 && code !== 1001) {
        console.warn(`[signage-node] WebSocket terputus (code=${code}${reason ? `, reason=${reason}` : ''})`);
      }
      this.connected = false;
      this.events.onStateChange?.(this.mode, false);
      this.handleWsFailure();
    };

    socket.onerror = () => {
      if (this.stopped || this.ws !== socket) return;
      this.connected = false;
    };
  }

  private async sendHello(socket: any = this.ws) {
    if (!socket || this.stopped || this.ws !== socket) return;
    // Q-01: Satuan kanonik hello.ts adalah detik epoch (selaras dengan X-Ts)
    const tsSec = this.clock.getCorrectedTimeSec();
    const nowMs = this.clock.getCorrectedTimeMs();
    const nonce = `hello-nonce-${nowMs}-${Math.random().toString(36).slice(2, 10)}`;
    const stringToSign = `${this.deviceId}\n${tsSec}\n${nonce}`;
    const sig = await this.signer['keyStore'].signP1363(stringToSign);

    if (this.stopped || this.ws !== socket) return;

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

    socket.send(JSON.stringify(envelope));
  }

  private handleWsMessage(envelope: WsEnvelope) {
    const { t, p, id } = envelope;

    if (t === 'welcome') {
      this.sessionId = typeof p?.session_id === 'string' && p.session_id.length > 0 ? p.session_id : null;
      if (p?.sig_ver === 2) {
        this.signer.setSigVersion(2);
      }
      this.events.onWelcome?.(p);
    } else if (t === 'manifest_changed' || t === 'manifest.changed') {
      this.events.onManifestChanged?.(p?.version);
      // Reply ack
      this.sendWsMessage('ack', { server_time: this.clock.getCorrectedTimeMs() }, id);
    } else if (t === 'cmd' || t.startsWith('cmd.')) {
      // N1-5 / ND-05: DILARANG mempercayai p.key yang dikirim di payload perintah; wajib memakai kunci ter-pin!
      const { key: _ignoredKey, ...cleanPayload } = p || {};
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
      this.outgoingSeq += 1;
      const envelope: WsEnvelope = {
        v: 1,
        t,
        id: ackId || `msg-${Date.now()}`,
        ts: this.clock.getCorrectedTimeMs(),
        seq: this.outgoingSeq,
        p
      };
      this.ws.send(JSON.stringify(envelope));
    }
  }

  private handleWsFailure() {
    if (this.stopped) return;
    this.wsFailures += 1;

    // Setelah 3 kegagalan WS beruntun -> fallback ke polling tiap 30 dtk & coba WS lagi tiap 5 menit
    if (this.wsFailures >= 3) {
      if (this.mode !== 'polling') {
        this.mode = 'polling';
        this.startPollingFallback();
        this.startPeriodicWsRestore();
      }
      this.clearReconnectTimer();
      return;
    }

    // Backoff eksponensial 1 -> 60 dtk dengan jitter ±20% dan penghormatan Retry-After
    const remainingRetryAfterMs = Math.max(0, this.retryAfterUntilMs - Date.now());
    const delayMs = computeBackoffDelayMs(
      this.reconnectAttempt,
      this.rng,
      remainingRetryAfterMs > 0 ? remainingRetryAfterMs : undefined
    );
    this.reconnectAttempt += 1;

    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      this.connectWs();
    }, delayMs);
    unrefTimer(this.reconnectTimer);
  }

  private startPollingFallback() {
    if (this.stopped) return;
    this.events.onStateChange?.('polling', true);
    this.clearPollingTimer();

    // Poll setiap 30 detik (POLLING_INTERVAL_SECONDS), hormati Retry-After
    this.pollingTimer = setInterval(() => {
      if (this.stopped) return;
      if (Date.now() < this.retryAfterUntilMs) return;
      this.events.onManifestChanged?.('polling_check');
    }, this.pollingIntervalMs);
    unrefTimer(this.pollingTimer);
  }

  private startPeriodicWsRestore() {
    if (this.stopped) return;
    this.clearPeriodicWsRetryTimer();

    // Coba WS kembali setiap 5 menit (WS_RECONNECT_LONG_INTERVAL_SECONDS = 300s)
    this.periodicWsRetryTimer = setInterval(() => {
      if (this.stopped || this.connected) return;
      if (Date.now() < this.retryAfterUntilMs) return;
      this.tryRestoreWs();
    }, this.wsRestoreIntervalMs);
    unrefTimer(this.periodicWsRetryTimer);
  }

  private tryRestoreWs() {
    if (this.stopped) return;
    // Pertahankan pollingTimer tetap berjalan hingga WS benar-benar terbuka (onopen)
    this.connectWs();
  }
}
