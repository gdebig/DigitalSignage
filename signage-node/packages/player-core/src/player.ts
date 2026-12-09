import type {
  NetAdapter,
  KeyStoreAdapter,
  StorageAdapter,
  DeviceInfoAdapter
} from './adapters.js';
import { ClockManager } from './clock.js';
import { SignerManager } from './signer.js';
import { ConnectionManager } from './connection.js';
import { TelemetryManager } from './telemetry.js';
import { SyncEngine } from './sync.js';
import { Scheduler } from './scheduler.js';
import { CommandHandler } from './command.js';
import { LockManager } from './lock.js';
import { Renderer } from './renderer.js';
import type { AuthStatus } from './auth-failure.js';
import type { AuthStatusDetail } from './sync.js';
import type { Manifest, ManifestItem, NodeState, PinVerifier, SigningKeyInfo } from '@signage/protocol';

export interface PlayerConfig {
  serverUrl: string;
  caFingerprint?: string;
  nodeName: string;
  deviceId?: string;
  deviceToken?: string;
  serverSigningKeys?: SigningKeyInfo[];
  pinVerifier?: PinVerifier | null;
  commandCallbacks?: import('./command.js').CommandCallbacks;
  nowProvider?: () => number;
  bootJitterMaxSeconds?: number;
  rng?: () => number;
}

export class PlayerCore {
  public clock: ClockManager;
  public signer: SignerManager;
  public connection: ConnectionManager;
  public telemetry: TelemetryManager;
  public sync: SyncEngine;
  public scheduler: Scheduler;
  public command: CommandHandler;
  public lock: LockManager;
  public renderer: Renderer;

  private state: NodeState = 'playing';

  constructor(
    public net: NetAdapter,
    public keyStore: KeyStoreAdapter,
    public storage: StorageAdapter,
    public deviceInfo: DeviceInfoAdapter,
    public config: PlayerConfig
  ) {
    this.clock = new ClockManager(this.config.nowProvider);
    this.signer = new SignerManager(
      this.keyStore,
      this.clock,
      this.config.deviceId || 'pending-device',
      this.config.deviceToken || 'pending-token',
      this.storage
    );
    if (Array.isArray(this.config.serverSigningKeys) && this.config.serverSigningKeys.length > 0) {
      this.signer.setServerSigningKeys(this.config.serverSigningKeys);
    }

    this.connection = new ConnectionManager(
      this.net,
      this.clock,
      this.signer,
      this.deviceInfo,
      this.config.serverUrl,
      this.config.deviceId || 'pending-device',
      {
        onWelcome: (welcome) => {
          this.clock.updateFromServerTime(welcome.server_time);
          this.clock.persistAnchor(this.storage).catch(() => {});
          this.sync.syncManifest();
        },
        onManifestChanged: () => {
          this.sync.syncManifest();
        },
        onCommand: (cmd) => {
          this.command.executeCommand(cmd);
        },
        onServerTimeSync: () => {
          this.clock.persistAnchor(this.storage).catch(() => {});
        },
        onBye: (reason) => {
          if (reason === 'revoked') {
            this.sync.handleRevoked('bye:revoked', 'device_revoked').catch(() => {});
          }
        }
      },
      {
        rng: this.config.rng,
        bootJitterMaxSeconds: this.config.bootJitterMaxSeconds
      }
    );

    this.telemetry = new TelemetryManager(
      this.net,
      this.storage,
      this.connection,
      this.signer,
      this.deviceInfo,
      this.config.serverUrl
    );

    this.renderer = new Renderer(this.storage, {
      onRenderError: (item, reason) => {
        void this.reportRenderError(item, reason);
      }
    });

    this.sync = new SyncEngine(
      this.net,
      this.storage,
      this.signer,
      this.telemetry,
      this.config.serverUrl,
      {
        onManifestActivated: (manifest: Manifest) => {
          this.renderer.setManifest(manifest);
          this.scheduler.setManifest(manifest);
          if (manifest.policy?.volume !== undefined) {
            this.renderer.setVolume(manifest.policy.volume);
          }
          if (manifest.pin_verifier) {
            this.lock.setPinVerifier(manifest.pin_verifier);
          }
          // Note: scheduler.setManifest(manifest) already calls evaluate(true) which invokes onItemChange.
          // We do not redundantly invoke onItemChangeHandler here to prevent aborting active media elements.
        },
        onAuthStatusChange: (status, detail) => {
          if (status === 'REVOKED') {
            this.scheduler.stop();
          }
          this.onAuthStatusChangeHandler?.(status, detail);
        },
        onRetryAfter: (delayMs) => {
          this.connection.applyRetryAfterMs(delayMs);
        },
        onDeviceUnpaired: (reason: string) => {
          this.onDeviceUnpairedHandler?.(reason);
        }
      },
      this.clock
    );

    this.scheduler = new Scheduler(this.clock, {
      onItemChange: (item: ManifestItem | null, remainingSec: number) => {
        const activeManifest = this.sync.getActiveManifest();
        this.telemetry.setNowPlaying(item ? item.id : null, activeManifest?.version || '');
        this.onItemChangeHandler?.(item, remainingSec);
      }
    });

    this.command = new CommandHandler(this.telemetry, {
      onReload: async () => {
        try {
          await this.sync.syncManifest();
        } catch {}
        if (this.config.commandCallbacks?.onReload) {
          this.config.commandCallbacks.onReload();
        } else if (typeof window !== 'undefined' && window.location) {
          window.location.reload();
        }
      },
      onRestart: () => {
        if (this.config.commandCallbacks?.onRestart) {
          this.config.commandCallbacks.onRestart();
        } else if (typeof window !== 'undefined' && window.location) {
          window.location.reload();
        }
      },
      onFreeze: (frozen) => {
        this.state = frozen ? 'frozen' : 'playing';
        this.telemetry.setState(this.state);
        this.config.commandCallbacks?.onFreeze?.(frozen);
      },
      onReset: () => {
        this.config.commandCallbacks?.onReset?.();
      },
      onScreenshot: async () => {
        // SN1-10 / ND-18: screenshot dapat dimatikan per layar (`policy.screenshots === false`)
        const activeManifest = this.sync.getActiveManifest();
        if (activeManifest?.policy?.screenshots === false) {
          return null;
        }
        let b64: string | null = null;
        if (this.config.commandCallbacks?.onScreenshot) {
          b64 = await this.config.commandCallbacks.onScreenshot();
        }
        if (b64) {
          // SN1-10 / ND-18: batas ukuran screenshot JPEG <= 2 MiB (base64 <= ~2.7 MiB)
          const rawB64 = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
          const approxBytes = Math.ceil((rawB64.length * 3) / 4);
          if (approxBytes > 2 * 1024 * 1024) {
            return null;
          }
          const capturedAt = Date.now();
          // 1. Send immediately via active authenticated WebSocket
          this.connection.sendWsMessage('screenshot', {
            data: b64,
            captured_at: capturedAt
          });

          // 2. Also send via REST upload as fallback
          try {
            const bodyStr = JSON.stringify({
              type: 'screenshot',
              data: b64,
              captured_at: capturedAt
            });
            const headers = await this.signer.buildSignedRestHeaders('POST', '/api/v1/player/uploads', bodyStr);
            await this.net.fetch(`${this.config.serverUrl}/api/v1/player/uploads`, {
              method: 'POST',
              headers: { ...headers, 'Content-Type': 'application/json' },
              body: bodyStr
            });
          } catch (err) {
            console.warn('REST screenshot upload fallback warning:', err);
          }
        }
        return b64;
      },
      onMigrate: this.config.commandCallbacks?.onMigrate,
      onPower: this.config.commandCallbacks?.onPower,
      onTokenRotate: async (newToken: string, graceExpiresAt?: number) => {
        this.signer.setDeviceToken(newToken);
        this.config.deviceToken = newToken;
        try {
          const rawCfg = await this.storage.getItem('player_config');
          if (rawCfg) {
            const parsed = JSON.parse(rawCfg);
            parsed.deviceToken = newToken;
            await this.storage.setItem('player_config', JSON.stringify(parsed));
          }
        } catch {}
        // Konfirmasi pemakaian token baru agar server langsung mencabut grace token lama (SC-12)
        try {
          const headers = await this.signer.buildSignedRestHeaders('GET', '/api/v1/player/check', '');
          await this.net.fetch(`${this.config.serverUrl}/api/v1/player/check`, {
            method: 'GET',
            headers
          });
        } catch {}
        await this.config.commandCallbacks?.onTokenRotate?.(newToken, graceExpiresAt);
      }
    });

    this.lock = new LockManager(this.telemetry, this.storage, this.clock);
    if (this.config.pinVerifier) {
      this.lock.setPinVerifier(this.config.pinVerifier);
    }
    this.lock.setRequirePin(Boolean(this.config.deviceId && this.config.deviceToken));
  }

  private onItemChangeHandler?: (item: ManifestItem | null, remainingSec: number) => void;
  private onDeviceUnpairedHandler?: (reason: string) => void;
  private onAuthStatusChangeHandler?: (status: AuthStatus, detail: AuthStatusDetail) => void;

  setOnItemChange(handler: (item: ManifestItem | null, remainingSec: number) => void) {
    this.onItemChangeHandler = handler;
  }

  setOnDeviceUnpaired(handler: (reason: string) => void) {
    this.onDeviceUnpairedHandler = handler;
  }

  setOnAuthStatusChange(handler: (status: AuthStatus, detail: AuthStatusDetail) => void) {
    this.onAuthStatusChangeHandler = handler;
  }

  getAuthStatus(): AuthStatus {
    return this.sync.getAuthStatus();
  }

  /**
   * N0-8: Melaporkan kegagalan render/media pada item aktif — melewati item segera,
   * menaikkan `error_count` untuk heartbeat, dan mencatat event `render_error`.
   */
  async reportRenderError(item: ManifestItem, reason: string): Promise<boolean> {
    const marked = this.scheduler.reportItemFailure(item.id);
    if (!marked) {
      return false;
    }
    this.telemetry.incrementErrorCount();
    await this.telemetry.recordEvent('render_error', {
      item_id: item.id,
      type: item.type,
      asset_id: item.asset_id ?? null,
      reason,
      manifest_version: this.sync.getActiveManifest()?.version || ''
    });
    return true;
  }

  async start() {
    await this.clock.loadAnchor(this.storage);
    await this.signer.loadPinnedKeys(this.storage);
    if (Array.isArray(this.config.serverSigningKeys) && this.config.serverSigningKeys.length > 0) {
      await this.signer.pinServerSigningKeys(this.config.serverSigningKeys, this.storage);
    }
    // N0-2 / Kontrak §10.6: bootstrap jam dari GET /healthz sebelum request bertanda tangan pertama
    await this.clock.bootstrapFromHealthz(this.config.serverUrl, this.net, this.storage);
    this.clock.startPeriodicAnchorPersistence(this.storage, 60_000);
    await this.lock.loadState();
    await this.telemetry.init();
    await this.sync.init();
    this.scheduler.start();
    this.connection.start();
    // Eagerly sync manifest on start via signed REST
    this.sync.syncManifest().catch(() => {});
  }

  stop() {
    this.clock.stopPeriodicAnchorPersistence();
    this.sync.stop();
    this.scheduler.stop();
    this.telemetry.stop();
    this.connection.stop();
  }

  getState(): NodeState {
    return this.state;
  }
}
