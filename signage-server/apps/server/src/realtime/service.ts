import type { WebSocket } from 'ws';
import type { Database } from '../db/database.js';
import type { KeyService } from '../keys/service.js';
import type { ManifestService } from '../manifest/service.js';
import {
  HELLO_TIMEOUT_SECONDS,
  WS_PING_INTERVAL_SECONDS,
  OFFLINE_THRESHOLD_SECONDS,
  formatRestStringToSign,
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
  pingTimer?: NodeJS.Timeout;
  helloTimer?: NodeJS.Timeout;
}

export class RealtimeService {
  private clients = new Map<string, ConnectedClient>(); // key: deviceId
  private offlineCheckInterval?: NodeJS.Timeout;

  constructor(
    private db: Database,
    private keyService: KeyService,
    private manifestService: ManifestService
  ) {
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
  }

  handleConnection(ws: WebSocket) {
    let client: ConnectedClient | null = null;

    // Timeout: client must send `hello` within 5 seconds
    const helloTimer = setTimeout(() => {
      if (!client || !client.authenticated) {
        ws.close(1008, 'Hello timeout (5s)');
      }
    }, HELLO_TIMEOUT_SECONDS * 1000);

    ws.on('message', async (data) => {
      try {
        const msg: WsEnvelope = JSON.parse(data.toString());
        await this.handleMessage(ws, msg, (c) => {
          client = c;
          client.helloTimer = helloTimer;
        });
      } catch (err: any) {
        ws.send(JSON.stringify({ v: 1, t: 'error', id: 'err', ts: Date.now(), p: { message: err.message } }));
      }
    });

    ws.on('close', () => {
      if (client) {
        if (client.pingTimer) clearInterval(client.pingTimer);
        if (client.helloTimer) clearTimeout(client.helloTimer);
        this.clients.delete(client.deviceId);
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
      const device = this.db.getDeviceById(hello.device_id);
      if (!device || device.revoked_at) {
        ws.close(1008, 'Device not found or revoked');
        return;
      }

      // Verify hello signature
      const stringToSign = `${hello.device_id}\n${hello.ts}\n${hello.nonce}`;
      const pubKey = createPublicKey({ key: device.public_key as any, format: 'jwk' });
      const valid = verifyP1363(pubKey, stringToSign, hello.sig);
      if (!valid) {
        ws.close(1008, 'Invalid hello signature');
        return;
      }

      // Link to screen if paired
      const screen = this.db.getScreenByDeviceId(device.id);
      if (screen) {
        screen.status = 'playing';
        screen.last_heartbeat_at = Date.now();
        this.db.saveScreen(screen);
      }

      const client: ConnectedClient = {
        ws,
        deviceId: device.id,
        screenId: screen?.id,
        authenticated: true,
        lastHeartbeatAt: Date.now()
      };
      this.clients.set(device.id, client);
      onAuth(client);

      // Start 25s ping
      client.pingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          ws.ping();
        }
      }, WS_PING_INTERVAL_SECONDS * 1000);

      // Send welcome response
      const manifest = screen ? this.manifestService.buildManifestForScreen(screen) : null;
      ws.send(
        JSON.stringify({
          v: 1,
          t: 'welcome',
          id: `w-${Date.now()}`,
          ts: Date.now(),
          p: {
            server_time: Date.now(),
            heartbeat_s: 30,
            manifest_version: manifest ? manifest.version : ''
          }
        })
      );

      // Deliver pending commands if any
      this.deliverPendingCommands(device.id);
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
        this.deliverPendingCommands(client.deviceId);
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
        screen.last_screenshot = p.data;
        screen.last_screenshot_at = p.captured_at || Date.now();
        this.db.saveScreen(screen);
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
    if (client && client.ws.readyState === 1) {
      client.ws.send(JSON.stringify(envelope));
      return true;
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

  private deliverPendingCommands(deviceId: string) {
    const client = this.clients.get(deviceId);
    if (!client || client.ws.readyState !== client.ws.OPEN) return;

    const pending = this.db.getPendingCommandsForDevice(deviceId);
    for (const item of pending) {
      client.ws.send(JSON.stringify(item.payload));
      this.db.markCommandDelivered(item.id);
    }
  }

  close() {
    if (this.offlineCheckInterval) {
      clearInterval(this.offlineCheckInterval);
    }
  }
}
