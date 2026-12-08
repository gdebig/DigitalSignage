import type { WebSocket } from 'ws';
import type { Repository } from '../db/repository.js';
import type { KeyService } from '../keys/service.js';
import type { ManifestService } from '../manifest/service.js';
import {
  CLOCK_SKEW_TOLERANCE_SECONDS,
  HEARTBEAT_INTERVAL_SECONDS,
  HELLO_TIMEOUT_SECONDS,
  WS_PING_INTERVAL_SECONDS,
  OFFLINE_THRESHOLD_SECONDS,
  verifyP1363,
  type WsEnvelope,
  type HelloPayload,
  type HeartbeatPayload,
  type StatusPayload,
  type EventPayload
} from '@signage/protocol';
import { createPublicKey } from 'node:crypto';

export interface ConnectedClient {
  ws: WebSocket;
  deviceId: string;
  screenId?: string;
  authenticated: boolean;
  lastHeartbeatAt: number;
  lastPongAt: number;
  isAlive: boolean;
  pingTimer?: NodeJS.Timeout;
  helloTimer?: NodeJS.Timeout;
}

export interface RealtimeServiceOptions {
  pingIntervalMs?: number;
}

export class RealtimeService {
  private clients = new Map<string, ConnectedClient>(); // key: deviceId
  private offlineCheckInterval?: NodeJS.Timeout;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;

  constructor(
    private db: Repository,
    private keyService: KeyService,
    private manifestService: ManifestService,
    options: RealtimeServiceOptions = {}
  ) {
    this.pingIntervalMs = options.pingIntervalMs ?? WS_PING_INTERVAL_SECONDS * 1000;
    this.pongTimeoutMs = 2 * this.pingIntervalMs;
    this.startOfflineChecker();
  }

  private startOfflineChecker() {
    this.offlineCheckInterval = setInterval(() => {
      const now = Date.now();
      const cutoff = now - OFFLINE_THRESHOLD_SECONDS * 1000;

      for (const screen of this.db.listScreens()) {
        if (screen.status === 'playing' || screen.status === 'locked') {
          if (screen.last_heartbeat_at && screen.last_heartbeat_at < cutoff) {
            screen.status = 'offline';
            this.db.saveScreen(screen);
          }
        }
      }
    }, 15000);
    if (typeof this.offlineCheckInterval.unref === 'function') {
      this.offlineCheckInterval.unref();
    }
  }

  handleConnection(ws: WebSocket) {
    let client: ConnectedClient | null = null;

    // Timeout: client must send `hello` within 5 seconds
    const helloTimer = setTimeout(() => {
      if (!client || !client.authenticated) {
        ws.close(1008, 'Hello timeout (5s)');
      }
    }, HELLO_TIMEOUT_SECONDS * 1000);
    if (typeof helloTimer.unref === 'function') {
      helloTimer.unref();
    }

    ws.on('pong', () => {
      if (client) {
        client.lastPongAt = Date.now();
        client.isAlive = true;
      }
    });

    ws.on('message', async (data) => {
      try {
        const msg: WsEnvelope = JSON.parse(data.toString());
        await this.handleMessage(ws, msg, (c) => {
          clearTimeout(helloTimer);
          client = c;
        });
      } catch (err: any) {
        ws.send(JSON.stringify({ v: 1, t: 'error', id: 'err', ts: Date.now(), p: { message: err.message } }));
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (client) {
        if (client.pingTimer) clearInterval(client.pingTimer);
        if (client.helloTimer) clearTimeout(client.helloTimer);
        if (this.clients.get(client.deviceId)?.ws === ws) {
          this.clients.delete(client.deviceId);
        }
      }
    });
  }

  private async handleMessage(
    ws: WebSocket,
    envelope: WsEnvelope,
    onAuth: (c: ConnectedClient) => void
  ) {
    const { t, id, p } = envelope;

    if (t === 'hello') {
      const hello = p as HelloPayload;
      if (
        !hello ||
        typeof hello.device_id !== 'string' ||
        !hello.device_id ||
        typeof hello.nonce !== 'string' ||
        !hello.nonce ||
        typeof hello.sig !== 'string' ||
        !hello.sig ||
        typeof hello.ts !== 'number' ||
        !Number.isFinite(hello.ts) ||
        hello.ts <= 0
      ) {
        ws.close(1008, 'Invalid hello payload');
        return;
      }

      // S0-5 / Q-01: Validasi toleransi jam |now - ts| <= ±5 menit.
      // Satuan kanonik hello.ts adalah detik epoch (sama dengan X-Ts);
      // normalisasi nilai >= 1e12 dari klien lama yang mengirim epoch ms.
      const now = Date.now();
      const currentSec = Math.floor(now / 1000);
      const helloTsSec =
        hello.ts >= 1_000_000_000_000 ? Math.floor(hello.ts / 1000) : Math.floor(hello.ts);
      if (Math.abs(currentSec - helloTsSec) > CLOCK_SKEW_TOLERANCE_SECONDS) {
        ws.close(1008, 'clock_skew');
        return;
      }

      const device = this.db.getDeviceById(hello.device_id);
      if (!device || device.revoked_at) {
        ws.close(1008, 'Device not found or revoked');
        return;
      }

      // S0-5: Anti-replay nonce check
      if (this.db.hasNonce(device.id, hello.nonce)) {
        ws.close(1008, 'nonce_reused');
        return;
      }

      // Verify hello signature
      const stringToSign = `${hello.device_id}\n${hello.ts}\n${hello.nonce}`;
      let pubKey: ReturnType<typeof createPublicKey>;
      try {
        pubKey = createPublicKey({ key: device.public_key as any, format: 'jwk' });
      } catch {
        ws.close(1008, 'Invalid device public key');
        return;
      }
      const valid = verifyP1363(pubKey, stringToSign, hello.sig);
      if (!valid) {
        ws.close(1008, 'Invalid hello signature');
        return;
      }

      // S0-5: Record hello nonce for anti-replay within tolerance window
      this.db.saveNonce(device.id, hello.nonce, now + CLOCK_SKEW_TOLERANCE_SECONDS * 1000);

      // Link to screen if paired
      const screen = this.db.getScreenByDeviceId(device.id);
      if (screen) {
        screen.status = 'playing';
        screen.last_heartbeat_at = now;
        this.db.saveScreen(screen);
      }

      // Capture any existing client before replacing so close handlers cannot evict the new client
      const existing = this.clients.get(device.id);

      const client: ConnectedClient = {
        ws,
        deviceId: device.id,
        screenId: screen?.id,
        authenticated: true,
        lastHeartbeatAt: now,
        lastPongAt: now,
        isAlive: true
      };
      this.clients.set(device.id, client);
      onAuth(client);

      // S0-4: Close previous connection for same device_id with code 4000 ('replaced')
      if (existing && existing.ws !== ws) {
        if (existing.pingTimer) clearInterval(existing.pingTimer);
        if (existing.helloTimer) clearTimeout(existing.helloTimer);
        try {
          if (
            existing.ws.readyState === existing.ws.OPEN ||
            existing.ws.readyState === existing.ws.CONNECTING
          ) {
            existing.ws.close(4000, 'replaced');
          } else if (existing.ws.readyState !== existing.ws.CLOSED) {
            existing.ws.terminate();
          }
        } catch {
          try {
            existing.ws.terminate();
          } catch {
            // ignore cleanup errors on dead socket
          }
        }
      } else if (existing && existing.ws === ws) {
        if (existing.pingTimer) clearInterval(existing.pingTimer);
        if (existing.helloTimer) clearTimeout(existing.helloTimer);
      }

      // Start 25s ping & pong liveness tracking (terminate if silent > 2x WS_PING_INTERVAL_SECONDS)
      client.pingTimer = setInterval(() => {
        if (ws.readyState !== ws.OPEN) {
          if (client.pingTimer) clearInterval(client.pingTimer);
          return;
        }
        const elapsedSincePong = Date.now() - client.lastPongAt;
        if (!client.isAlive || elapsedSincePong > this.pongTimeoutMs) {
          if (client.pingTimer) clearInterval(client.pingTimer);
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          return;
        }
        client.isAlive = false;
        try {
          ws.ping();
        } catch {
          if (client.pingTimer) clearInterval(client.pingTimer);
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }, this.pingIntervalMs);
      if (typeof client.pingTimer.unref === 'function') {
        client.pingTimer.unref();
      }

      // Send welcome response (S0-5: heartbeat_s from screen.policy.heartbeat_s)
      const manifest = screen ? this.manifestService.buildManifestForScreen(screen) : null;
      const policyHeartbeatS = screen?.policy?.heartbeat_s;
      const heartbeatS =
        typeof policyHeartbeatS === 'number' && Number.isFinite(policyHeartbeatS) && policyHeartbeatS > 0
          ? policyHeartbeatS
          : HEARTBEAT_INTERVAL_SECONDS;
      ws.send(
        JSON.stringify({
          v: 1,
          t: 'welcome',
          id: `w-${Date.now()}`,
          ts: Date.now(),
          p: {
            server_time: Date.now(),
            heartbeat_s: heartbeatS,
            manifest_version: manifest ? manifest.version : ''
          }
        })
      );

      // Deliver pending commands to the current active socket
      this.deliverPendingCommands(ws);
      return;
    }

    const client = this.getClientByWs(ws);
    if (!client || !client.authenticated) {
      ws.close(1008, 'Unauthenticated');
      return;
    }

    if (t === 'heartbeat') {
      const hb = p as HeartbeatPayload;
      client.lastHeartbeatAt = Date.now();

      let cmdPending = false;
      const pending = this.db.getPendingCommandsForDevice(client.deviceId);
      if (pending.length > 0) cmdPending = true;

      if (client.screenId) {
        const screen = this.db.getScreenById(client.screenId);
        if (screen) {
          screen.status = hb.state;
          screen.last_heartbeat_at = Date.now();
          this.db.saveScreen(screen);
        }
      }

      // Respond with ack
      ws.send(
        JSON.stringify({
          v: 1,
          t: 'ack',
          id,
          ts: Date.now(),
          p: {
            server_time: Date.now(),
            manifest_version: hb.manifest_version,
            cmd_pending: cmdPending
          }
        })
      );

      if (cmdPending) {
        this.deliverPendingCommands(ws);
      }
    } else if (t === 'status') {
      const status = p as StatusPayload;
      if (client.screenId) {
        const screen = this.db.getScreenById(client.screenId);
        if (screen) {
          screen.status = status.state;
          this.db.saveScreen(screen);
        }
      }
      ws.send(JSON.stringify({ v: 1, t: 'ack', id, ts: Date.now(), p: {} }));
    } else if (t === 'event') {
      const event = p as EventPayload;
      this.db.saveEvent({
        id: id || `ev-${Date.now()}`,
        device_id: client.deviceId,
        kind: event.kind,
        detail: event.detail,
        ts: Date.now()
      });
      ws.send(JSON.stringify({ v: 1, t: 'ack', id, ts: Date.now(), p: {} }));
    } else if (t === 'screenshot') {
      const screen = (client.screenId ? this.db.getScreenById(client.screenId) : null) || this.db.getScreenByDeviceId(client.deviceId);
      if (screen && p?.data) {
        this.db.saveScreenScreenshot(screen.id, String(p.data), p.captured_at || Date.now());
      }
      ws.send(JSON.stringify({ v: 1, t: 'ack', id, ts: Date.now(), p: {} }));
    }
  }

  private getClientByWs(ws: WebSocket): ConnectedClient | undefined {
    for (const c of this.clients.values()) {
      if (c.ws === ws) return c;
    }
    return undefined;
  }

  notifyManifestChanged(screenId: string, version: string) {
    const screen = this.db.getScreenById(screenId);
    if (!screen || !screen.device_id) return;

    const client = this.clients.get(screen.device_id);
    if (client && client.ws.readyState === client.ws.OPEN) {
      client.ws.send(
        JSON.stringify({
          v: 1,
          t: 'manifest.changed',
          id: `mc-${Date.now()}`,
          ts: Date.now(),
          p: { version }
        })
      );
    }
  }

  sendCommand(screenId: string, cmd: string, params: Record<string, any> = {}): boolean {
    const screen = this.db.getScreenById(screenId);
    if (!screen || !screen.device_id) return false;

    const signedCmd = this.keyService.signCommand({
      cmd,
      ...params
    });

    const envelope: WsEnvelope = {
      v: 1,
      t: cmd,
      id: `cmd-${Date.now()}`,
      ts: Date.now(),
      p: {
        ...signedCmd,
        key: this.keyService.getKeyInfo()
      }
    };

    const client = this.clients.get(screen.device_id);
    if (client && client.ws.readyState === client.ws.OPEN) {
      try {
        client.ws.send(JSON.stringify(envelope));
        return true;
      } catch {
        // Fall through to queue pending command
      }
    }

    // Queue for later delivery
    this.db.savePendingCommand({
      id: envelope.id,
      screen_id: screen.id,
      device_id: screen.device_id,
      payload: envelope,
      created_at: Date.now()
    });
    return false;
  }

  private deliverPendingCommands(ws: WebSocket) {
    const client = this.getClientByWs(ws);
    if (!client || client.ws.readyState !== client.ws.OPEN) return;
    if (this.clients.get(client.deviceId)?.ws !== ws) return;

    const pending = this.db.getPendingCommandsForDevice(client.deviceId);
    for (const item of pending) {
      const active = this.clients.get(client.deviceId);
      if (!active || active.ws !== ws || active.ws.readyState !== active.ws.OPEN) {
        break;
      }
      try {
        active.ws.send(JSON.stringify(item.payload));
        this.db.markCommandDelivered(item.id);
      } catch {
        break;
      }
    }
  }

  close() {
    if (this.offlineCheckInterval) {
      clearInterval(this.offlineCheckInterval);
      this.offlineCheckInterval = undefined;
    }
    for (const client of this.clients.values()) {
      if (client.pingTimer) clearInterval(client.pingTimer);
      if (client.helloTimer) clearTimeout(client.helloTimer);
    }
    this.clients.clear();
  }
}
