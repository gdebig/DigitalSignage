import { ClockManager } from './clock.js';
import { SignerManager } from './signer.js';
import { ConnectionManager } from './connection.js';
import { TelemetryManager } from './telemetry.js';
import { SyncEngine } from './sync.js';
import { Scheduler } from './scheduler.js';
import { CommandHandler } from './command.js';
import { LockManager } from './lock.js';
import { Renderer } from './renderer.js';
export class PlayerCore {
    net;
    keyStore;
    storage;
    deviceInfo;
    config;
    clock;
    signer;
    connection;
    telemetry;
    sync;
    scheduler;
    command;
    lock;
    renderer;
    state = 'playing';
    constructor(net, keyStore, storage, deviceInfo, config) {
        this.net = net;
        this.keyStore = keyStore;
        this.storage = storage;
        this.deviceInfo = deviceInfo;
        this.config = config;
        this.clock = new ClockManager();
        this.signer = new SignerManager(this.keyStore, this.clock, this.config.deviceId || 'pending-device', this.config.deviceToken || 'pending-token');
        this.connection = new ConnectionManager(this.net, this.clock, this.signer, this.deviceInfo, this.config.serverUrl, this.config.deviceId || 'pending-device', {
            onWelcome: (welcome) => {
                this.clock.updateFromServerTime(welcome.server_time);
                this.sync.syncManifest();
            },
            onManifestChanged: () => {
                this.sync.syncManifest();
            },
            onCommand: (cmd) => {
                this.command.executeCommand(cmd);
            }
        });
        this.telemetry = new TelemetryManager(this.net, this.storage, this.connection, this.signer, this.deviceInfo, this.config.serverUrl);
        this.renderer = new Renderer(this.storage);
        this.sync = new SyncEngine(this.net, this.storage, this.signer, this.telemetry, this.config.serverUrl, {
            onManifestActivated: (manifest) => {
                this.renderer.setManifest(manifest);
                this.scheduler.setManifest(manifest);
                if (manifest.policy?.volume !== undefined) {
                    this.renderer.setVolume(manifest.policy.volume);
                }
                if (manifest.pin_verifier) {
                    this.lock.setPinVerifier(manifest.pin_verifier);
                }
                // Immediately trigger render for newly activated manifest
                const currentItem = this.scheduler.getCurrentItem();
                if (currentItem) {
                    this.onItemChangeHandler?.(currentItem, 0);
                }
            },
            onDeviceUnpaired: (reason) => {
                this.onDeviceUnpairedHandler?.(reason);
            }
        });
        this.scheduler = new Scheduler(this.clock, {
            onItemChange: (item, remainingSec) => {
                const activeManifest = this.sync.getActiveManifest();
                this.telemetry.setNowPlaying(item ? item.id : null, activeManifest?.version || '');
                this.onItemChangeHandler?.(item, remainingSec);
            }
        });
        this.command = new CommandHandler(this.telemetry, {
            onReload: async () => {
                try {
                    await this.sync.syncManifest();
                }
                catch { }
                if (this.config.commandCallbacks?.onReload) {
                    this.config.commandCallbacks.onReload();
                }
                else if (typeof window !== 'undefined' && window.location) {
                    window.location.reload();
                }
            },
            onRestart: () => {
                if (this.config.commandCallbacks?.onRestart) {
                    this.config.commandCallbacks.onRestart();
                }
                else if (typeof window !== 'undefined' && window.location) {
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
                let b64 = null;
                if (this.config.commandCallbacks?.onScreenshot) {
                    b64 = await this.config.commandCallbacks.onScreenshot();
                }
                if (b64) {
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
                    }
                    catch (err) {
                        console.warn('REST screenshot upload fallback warning:', err);
                    }
                }
                return b64;
            },
            onMigrate: this.config.commandCallbacks?.onMigrate
        });
        this.lock = new LockManager(this.telemetry);
    }
    onItemChangeHandler;
    onDeviceUnpairedHandler;
    setOnItemChange(handler) {
        this.onItemChangeHandler = handler;
    }
    setOnDeviceUnpaired(handler) {
        this.onDeviceUnpairedHandler = handler;
    }
    async start() {
        await this.telemetry.init();
        await this.sync.init();
        this.scheduler.start();
        this.connection.start();
        // Eagerly sync manifest on start via signed REST
        this.sync.syncManifest().catch(() => { });
    }
    stop() {
        this.scheduler.stop();
        this.telemetry.stop();
        this.connection.stop();
    }
    getState() {
        return this.state;
    }
}
//# sourceMappingURL=player.js.map