import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';
import { thenMaybe, type MaybePromise, type Repository } from '../db/repository.js';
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
import { createPublicKey, randomUUID } from 'node:crypto';
import { mergeScreenTelemetry } from '../screens/diagnostics.js';
import { isJsonDepthAllowed, wsInboundEnvelopeSchema } from '../security/validation.js';

export interface ConnectedClient {
  ws: WebSocket;
  deviceId: string;
  screenId?: string;
  sessionId: string;
  lastSeq: number;
  authenticated: boolean;
  lastHeartbeatAt: number;
  lastPongAt: number;
  isAlive: boolean;
  pingTimer?: NodeJS.Timeout;
  helloTimer?: NodeJS.Timeout;
}

export interface SseClient {
  deviceId: string;
  screenId?: string;
  req: IncomingMessage;
  res: ServerResponse;
  keepaliveTimer?: NodeJS.Timeout;
  closed: boolean;
}

export interface RealtimeServiceOptions {
  pingIntervalMs?: number;
  sseKeepaliveMs?: number;
  maxConnectionsPerIp?: number;
  maxConnectionsTotal?: number;
}

export class RealtimeService {
  private clients = new Map<string, ConnectedClient>(); // key: deviceId
  private sseClients = new Map<string, SseClient>(); // key: deviceId
  private activeWs = new Set<WebSocket>();
  private activeWsByIp = new Map<string, Set<WebSocket>>();
  private offlineCheckInterval?: NodeJS.Timeout;
  private readonly pingIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly sseKeepaliveMs: number;
  private readonly maxConnectionsPerIp: number;
  private readonly maxConnectionsTotal: number;

  constructor(
    private db: Repository,
    private keyService: KeyService,
    private manifestService: ManifestService,
    options: RealtimeServiceOptions = {}
  ) {
    this.pingIntervalMs = options.pingIntervalMs ?? WS_PING_INTERVAL_SECONDS * 1000;
    this.pongTimeoutMs = 2 * this.pingIntervalMs;
    this.sseKeepaliveMs = options.sseKeepaliveMs ?? 25_000;
    this.maxConnectionsPerIp = options.maxConnectionsPerIp ?? 20;
    this.maxConnectionsTotal = options.maxConnectionsTotal ?? 500;
    this.startOfflineChecker();
  }

  private startOfflineChecker() {
    this.offlineCheckInterval = setInterval(() => {
      const now = Date.now();
      const cutoff = now - OFFLINE_THRESHOLD_SECONDS * 1000;

      void Promise.resolve(this.db.listScreens())
        .then(async (screens) => {
          for (const screen of screens) {
            if (screen.status === 'playing' || screen.status === 'locked') {
              if (screen.last_heartbeat_at && screen.last_heartbeat_at < cutoff) {
                screen.status = 'offline';
                await this.db.saveScreen(screen);
              }
            }
          }
        })
        .catch(() => {});
    }, 15000);
    if (typeof this.offlineCheckInterval.unref === 'function') {
      this.offlineCheckInterval.unref();
    }
  }

  handleConnection(ws: WebSocket, clientIp = 'unknown') {
    const normalizedIp = (clientIp || 'unknown').trim() || 'unknown';
    const ipSet = this.activeWsByIp.get(normalizedIp);
    const currentIpCount = ipSet?.size ?? 0;
    if (this.activeWs.size >= this.maxConnectionsTotal || currentIpCount >= this.maxConnectionsPerIp) {
      try {
        ws.close(1013, 'Too many WebSocket connections');
      } catch {
        // ignore
      }
      return;
    }

    this.activeWs.add(ws);
    if (ipSet) {
      ipSet.add(ws);
    } else {
      this.activeWsByIp.set(normalizedIp, new Set([ws]));
    }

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

    ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data.toString());
        if (!isJsonDepthAllowed(parsed)) {
          ws.send(JSON.stringify({ v: 1, t: 'error', id: 'err', ts: Date.now(), p: { code: 'invalid_payload', message: 'JSON depth exceeds limit' } }));
          return;
        }
        const validated = wsInboundEnvelopeSchema.safeParse(parsed);
        if (!validated.success) {
          ws.send(JSON.stringify({ v: 1, t: 'error', id: 'err', ts: Date.now(), p: { code: 'invalid_payload', message: 'Invalid WebSocket envelope' } }));
          return;
        }
        const msg = parsed as WsEnvelope & { seq?: number };
        const res = this.handleMessage(ws, msg, (c) => {
          clearTimeout(helloTimer);
          client = c;
        });
        if (res && typeof (res as Promise<void>).catch === 'function') {
          (res as Promise<void>).catch((err: any) => {
            ws.send(JSON.stringify({ v: 1, t: 'error', id: 'err', ts: Date.now(), p: { message: err?.message || String(err) } }));
          });
        }
      } catch (err: any) {
        ws.send(JSON.stringify({ v: 1, t: 'error', id: 'err', ts: Date.now(), p: { message: err.message } }));
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      this.activeWs.delete(ws);
      const set = this.activeWsByIp.get(normalizedIp);
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          this.activeWsByIp.delete(normalizedIp);
        }
      }
      if (client) {
        if (client.pingTimer) clearInterval(client.pingTimer);
        if (client.helloTimer) clearTimeout(client.helloTimer);
        if (this.clients.get(client.deviceId)?.ws === ws) {
          this.clients.delete(client.deviceId);
        }
      }
    });
  }

  private handleMessage(
    ws: WebSocket,
    envelope: WsEnvelope,
    onAuth: (c: ConnectedClient) => void
  ): MaybePromise<void> {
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

      const now = Date.now();
      const currentSec = Math.floor(now / 1000);
      const helloTsSec =
        hello.ts >= 1_000_000_000_000 ? Math.floor(hello.ts / 1000) : Math.floor(hello.ts);
      if (Math.abs(currentSec - helloTsSec) > CLOCK_SKEW_TOLERANCE_SECONDS) {
        ws.close(1008, 'clock_skew');
        return;
      }

      // S1-4: Bila repository belum siap/turun, tutup soket dengan 1013 (Try Again Later / transient), bukan 1008
      const finishHello = () =>
        thenMaybe(this.db.getDeviceById(hello.device_id), (device) => {
          if (!device || device.revoked_at) {
            ws.close(1008, 'Device not found or revoked');
            return;
          }

        return thenMaybe(this.db.hasNonce(device.id, hello.nonce), (reused) => {
          if (reused) {
            ws.close(1008, 'nonce_reused');
            return;
          }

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

          return thenMaybe(
            this.db.saveNonce(device.id, hello.nonce, now + CLOCK_SKEW_TOLERANCE_SECONDS * 2 * 1000),
            () =>
              thenMaybe(this.db.getScreenByDeviceId(device.id), (screen) => {
                const saveScreenOp = screen
                  ? (() => {
                      screen.status = 'playing';
                      screen.last_heartbeat_at = now;
                      return this.db.saveScreen(screen);
                    })()
                  : undefined;

                return thenMaybe(saveScreenOp, () => {
                  const existing = this.clients.get(device.id);

                  const client: ConnectedClient = {
                    ws,
                    deviceId: device.id,
                    screenId: screen?.id,
                    sessionId: randomUUID(),
                    lastSeq: -1,
                    authenticated: true,
                    lastHeartbeatAt: now,
                    lastPongAt: now,
                    isAlive: true
                  };
                  this.clients.set(device.id, client);
                  onAuth(client);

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
                        // ignore
                      }
                    }
                  } else if (existing && existing.ws === ws) {
                    if (existing.pingTimer) clearInterval(existing.pingTimer);
                    if (existing.helloTimer) clearTimeout(existing.helloTimer);
                  }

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

                  const manifestOp = screen ? this.manifestService.buildManifestForScreen(screen) : null;
                  return thenMaybe(manifestOp, (manifest) => {
                    const policyHeartbeatS = screen?.policy?.heartbeat_s;
                    const heartbeatS =
                      typeof policyHeartbeatS === 'number' &&
                      Number.isFinite(policyHeartbeatS) &&
                      policyHeartbeatS > 0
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
                          session_id: client.sessionId,
                          sig_ver: 2,
                          heartbeat_s: heartbeatS,
                          manifest_version: manifest ? manifest.version : ''
                        }
                      })
                    );
                    return this.deliverPendingCommands(ws);
                  });
                });
              })
          );
        });
      });

      const guarded = thenMaybe(this.db.isHealthy(), (healthy) => {
        if (!healthy) {
          ws.close(1013, 'Database temporarily unavailable');
          return;
        }
        return finishHello();
      });

      if (guarded && typeof (guarded as Promise<void>).catch === 'function') {
        return (guarded as Promise<void>).catch(() => {
          ws.close(1013, 'Database temporarily unavailable');
        });
      }
      return guarded;
    }

    const client = this.getClientByWs(ws);
    if (!client || !client.authenticated) {
      ws.close(1008, 'Unauthenticated');
      return;
    }

    // SC-06 / SEC-T27: Validasi nomor urut `seq` monoton per sesi bila disertakan klien
    const seq = (envelope as any).seq;
    if (typeof seq === 'number') {
      if (!Number.isInteger(seq) || seq <= client.lastSeq) {
        ws.send(
          JSON.stringify({
            v: 1,
            t: 'error',
            id: id || 'err',
            ts: Date.now(),
            p: { code: 'seq_rollback', message: 'WebSocket sequence number must strictly increase' }
          })
        );
        return;
      }
      client.lastSeq = seq;
    }

    if (t === 'heartbeat') {
      const hb = p as HeartbeatPayload;
      client.lastHeartbeatAt = Date.now();

      return thenMaybe(this.db.getPendingCommandsForDevice(client.deviceId), (pending) => {
        const cmdPending = pending.length > 0;
        const updateScreenOp = client.screenId
          ? thenMaybe(this.db.getScreenById(client.screenId), (screen) => {
              if (!screen) return;
              screen.status = hb.state;
              screen.last_heartbeat_at = Date.now();
              screen.diagnostics = mergeScreenTelemetry(screen.diagnostics, hb as any);
              return this.db.saveScreen(screen);
            })
          : undefined;

        return thenMaybe(updateScreenOp, () => {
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
            return this.deliverPendingCommands(ws);
          }
        });
      });
    } else if (t === 'status') {
      const status = p as StatusPayload;
      const updateOp = client.screenId
        ? thenMaybe(this.db.getScreenById(client.screenId), (screen) => {
            if (!screen) return;
            screen.status = status.state;
            screen.last_heartbeat_at = Date.now();
            screen.diagnostics = mergeScreenTelemetry(screen.diagnostics, status as any);
            return this.db.saveScreen(screen);
          })
        : undefined;
      return thenMaybe(updateOp, () => {
        ws.send(JSON.stringify({ v: 1, t: 'ack', id, ts: Date.now(), p: {} }));
      });
    } else if (t === 'event') {
      const event = p as EventPayload;
      return thenMaybe(
        this.db.saveEvent({
          id: id || `ev-${Date.now()}`,
          device_id: client.deviceId,
          kind: event.kind,
          detail: event.detail,
          ts: Date.now()
        }),
        () => {
          ws.send(JSON.stringify({ v: 1, t: 'ack', id, ts: Date.now(), p: {} }));
        }
      );
    } else if (t === 'screenshot') {
      const screenOp = client.screenId
        ? thenMaybe(this.db.getScreenById(client.screenId), (s) => s ?? this.db.getScreenByDeviceId(client.deviceId))
        : this.db.getScreenByDeviceId(client.deviceId);
      return thenMaybe(screenOp, (screen) => {
        const saveOp =
          screen && p?.data
            ? this.db.saveScreenScreenshot(screen.id, String(p.data), p.captured_at || Date.now())
            : undefined;
        return thenMaybe(saveOp, () => {
          ws.send(JSON.stringify({ v: 1, t: 'ack', id, ts: Date.now(), p: {} }));
        });
      });
    }
  }

  private getClientByWs(ws: WebSocket): ConnectedClient | undefined {
    for (const c of this.clients.values()) {
      if (c.ws === ws) return c;
    }
    return undefined;
  }

  handleSseConnection(deviceId: string, req: IncomingMessage, res: ServerResponse): MaybePromise<void> {
    const existing = this.sseClients.get(deviceId);
    if (existing) {
      this.closeSseClient(existing);
    }

    const now = Date.now();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'X-Server-Time': String(now)
    });
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    const client: SseClient = {
      deviceId,
      req,
      res,
      closed: false
    };
    this.sseClients.set(deviceId, client);

    const onDisconnect = () => {
      this.closeSseClient(client);
    };
    req.once('close', onDisconnect);
    res.once('close', onDisconnect);
    res.once('error', onDisconnect);

    client.keepaliveTimer = setInterval(() => {
      if (client.closed || res.writableEnded || res.destroyed) {
        this.closeSseClient(client);
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        this.closeSseClient(client);
      }
    }, this.sseKeepaliveMs);
    if (typeof client.keepaliveTimer.unref === 'function') {
      client.keepaliveTimer.unref();
    }

    return thenMaybe(this.db.getScreenByDeviceId(deviceId), (screen) => {
      if (client.closed) return;
      client.screenId = screen?.id;

      const saveScreenOp = screen
        ? (() => {
            screen.status = 'playing';
            screen.last_heartbeat_at = Date.now();
            return this.db.saveScreen(screen);
          })()
        : undefined;

      return thenMaybe(saveScreenOp, () => {
        if (client.closed) return;
        const manifestOp = screen ? this.manifestService.buildManifestForScreen(screen) : null;
        return thenMaybe(manifestOp, (manifest) => {
          if (client.closed) return;
          const policyHeartbeatS = screen?.policy?.heartbeat_s;
          const heartbeatS =
            typeof policyHeartbeatS === 'number' &&
            Number.isFinite(policyHeartbeatS) &&
            policyHeartbeatS > 0
              ? policyHeartbeatS
              : HEARTBEAT_INTERVAL_SECONDS;

          const welcomeEnvelope: WsEnvelope = {
            v: 1,
            t: 'welcome',
            id: `w-sse-${Date.now()}`,
            ts: Date.now(),
            p: {
              server_time: Date.now(),
              heartbeat_s: heartbeatS,
              manifest_version: manifest ? manifest.version : ''
            }
          };
          this.writeSseEnvelope(client, welcomeEnvelope);
          return this.deliverPendingCommandsToSse(client);
        });
      });
    });
  }

  private writeSseEnvelope(client: SseClient, envelope: WsEnvelope): boolean {
    if (client.closed || client.res.writableEnded || client.res.destroyed) {
      return false;
    }
    try {
      const eventName = String(envelope.t || 'message').replace(/[\r\n]/g, '');
      const eventId = String(envelope.id || `sse-${Date.now()}`).replace(/[\r\n]/g, '');
      client.res.write(`event: ${eventName}\nid: ${eventId}\ndata: ${JSON.stringify(envelope)}\n\n`);
      return true;
    } catch {
      this.closeSseClient(client);
      return false;
    }
  }

  private closeSseClient(client: SseClient) {
    if (client.closed) return;
    client.closed = true;
    if (client.keepaliveTimer) {
      clearInterval(client.keepaliveTimer);
      client.keepaliveTimer = undefined;
    }
    if (this.sseClients.get(client.deviceId) === client) {
      this.sseClients.delete(client.deviceId);
    }
    try {
      if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.end();
      }
    } catch {
      // ignore
    }
  }

  private deliverPendingCommandsToSse(client: SseClient): MaybePromise<void> {
    if (client.closed || this.sseClients.get(client.deviceId) !== client) return;

    return thenMaybe(this.db.getPendingCommandsForDevice(client.deviceId), (pending) => {
      const deliverNext = (idx: number): MaybePromise<void> => {
        if (idx >= pending.length) return;
        const item = pending[idx];
        const active = this.sseClients.get(client.deviceId);
        if (!active || active !== client || active.closed) {
          return;
        }
        const expiresAt = item.expires_at ?? item.payload?.p?.expires_at;
        if (typeof expiresAt === 'number' && expiresAt <= Date.now()) {
          return thenMaybe(this.db.markCommandDelivered(item.id), () => deliverNext(idx + 1));
        }
        const ok = this.writeSseEnvelope(active, item.payload);
        if (!ok) return;
        return thenMaybe(this.db.markCommandDelivered(item.id), () => deliverNext(idx + 1));
      };
      return deliverNext(0);
    });
  }

  notifyManifestChanged(screenId: string, version: string): MaybePromise<void> {
    return thenMaybe(this.db.getScreenById(screenId), (screen) => {
      if (!screen || !screen.device_id) return;

      const envelope: WsEnvelope = {
        v: 1,
        t: 'manifest.changed',
        id: `mc-${Date.now()}`,
        ts: Date.now(),
        p: { version }
      };

      const client = this.clients.get(screen.device_id);
      if (client && client.ws.readyState === client.ws.OPEN) {
        client.ws.send(JSON.stringify(envelope));
        return;
      }

      const sseClient = this.sseClients.get(screen.device_id);
      if (sseClient && !sseClient.closed) {
        this.writeSseEnvelope(sseClient, envelope);
      }
    });
  }

  sendCommand(screenId: string, cmd: string, params: Record<string, any> = {}): MaybePromise<boolean> {
    const LIVE_COMMAND_TTL_MS = 2 * 60 * 1000; // 2 menit untuk perintah langsung (SC-08)
    const OFFLINE_COMMAND_TTL_MS = 24 * 60 * 60 * 1000; // 24 jam untuk antrean offline (SC-08)

    return thenMaybe(this.db.getScreenById(screenId), (screen) => {
      if (!screen || !screen.device_id) return false;

      const client = this.clients.get(screen.device_id);
      const sseClient = this.sseClients.get(screen.device_id);
      const isOnline =
        Boolean(client && client.ws.readyState === client.ws.OPEN) ||
        Boolean(sseClient && !sseClient.closed);

      const issuedAt = Date.now();
      const commandId = randomUUID();
      const ttlMs = isOnline ? LIVE_COMMAND_TTL_MS : OFFLINE_COMMAND_TTL_MS;
      const expiresAt = issuedAt + ttlMs;

      const signedCmd = this.keyService.signCommand({
        cmd,
        command_id: commandId,
        device_id: screen.device_id,
        issued_at: issuedAt,
        expires_at: expiresAt,
        ...params
      });

      const envelope: WsEnvelope = {
        v: 1,
        t: cmd,
        id: `cmd-${commandId}`,
        ts: issuedAt,
        p: {
          ...signedCmd,
          key: this.keyService.getKeyInfo()
        }
      };

      if (client && client.ws.readyState === client.ws.OPEN) {
        try {
          client.ws.send(JSON.stringify(envelope));
          return true;
        } catch {
          // Fall through to SSE / pending command queue
        }
      }

      if (sseClient && !sseClient.closed) {
        if (this.writeSseEnvelope(sseClient, envelope)) {
          return true;
        }
      }

      return thenMaybe(
        this.db.savePendingCommand({
          id: envelope.id,
          screen_id: screen.id,
          device_id: screen.device_id,
          payload: envelope,
          created_at: issuedAt,
          expires_at: expiresAt
        }),
        () => false
      );
    });
  }

  private deliverPendingCommands(ws: WebSocket): MaybePromise<void> {
    const client = this.getClientByWs(ws);
    if (!client || client.ws.readyState !== client.ws.OPEN) return;
    if (this.clients.get(client.deviceId)?.ws !== ws) return;

    return thenMaybe(this.db.getPendingCommandsForDevice(client.deviceId), (pending) => {
      const deliverNext = (idx: number): MaybePromise<void> => {
        if (idx >= pending.length) return;
        const item = pending[idx];
        const active = this.clients.get(client.deviceId);
        if (!active || active.ws !== ws || active.ws.readyState !== active.ws.OPEN) {
          return;
        }
        const expiresAt = item.expires_at ?? item.payload?.p?.expires_at;
        if (typeof expiresAt === 'number' && expiresAt <= Date.now()) {
          return thenMaybe(this.db.markCommandDelivered(item.id), () => deliverNext(idx + 1));
        }
        try {
          active.ws.send(JSON.stringify(item.payload));
        } catch {
          return;
        }
        return thenMaybe(this.db.markCommandDelivered(item.id), () => deliverNext(idx + 1));
      };
      return deliverNext(0);
    });
  }

  /**
   * SK1-5 / SC-15 / SEC-T29: Tutup koneksi WS & SSE perangkat seketika saat dicabut (`bye{reason}`).
   */
  disconnectDevice(deviceId: string, reason: 'revoked' | 'frozen' | 'upgrade' = 'revoked'): boolean {
    let disconnected = false;
    const byeEnvelope: WsEnvelope = {
      v: 1,
      t: 'bye',
      id: `bye-${randomUUID()}`,
      ts: Date.now(),
      p: { reason }
    };

    const client = this.clients.get(deviceId);
    if (client) {
      this.clients.delete(deviceId);
      if (client.pingTimer) clearInterval(client.pingTimer);
      if (client.helloTimer) clearTimeout(client.helloTimer);
      try {
        if (client.ws.readyState === client.ws.OPEN) {
          client.ws.send(JSON.stringify(byeEnvelope));
        }
        if (client.ws.readyState === client.ws.OPEN || client.ws.readyState === client.ws.CONNECTING) {
          client.ws.close(4003, reason);
        } else if (client.ws.readyState !== client.ws.CLOSED) {
          client.ws.terminate();
        }
      } catch {
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
      }
      disconnected = true;
    }

    const sseClient = this.sseClients.get(deviceId);
    if (sseClient) {
      this.writeSseEnvelope(sseClient, byeEnvelope);
      this.closeSseClient(sseClient);
      disconnected = true;
    }

    return disconnected;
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
    for (const sseClient of Array.from(this.sseClients.values())) {
      this.closeSseClient(sseClient);
    }
    this.sseClients.clear();
  }
}
