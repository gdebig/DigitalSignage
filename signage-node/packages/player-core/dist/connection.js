import { WS_SUBPROTOCOL, BACKOFF_INITIAL_SECONDS, BACKOFF_JITTER_RATIO } from '@signage/protocol';
export class ConnectionManager {
    net;
    clock;
    signer;
    deviceInfo;
    serverUrl;
    deviceId;
    events;
    mode = 'ws';
    ws = null;
    wsFailures = 0;
    backoffSec = BACKOFF_INITIAL_SECONDS;
    reconnectTimer = null;
    periodicWsRetryTimer = null;
    pollingTimer = null;
    connected = false;
    stopped = false;
    constructor(net, clock, signer, deviceInfo, serverUrl, deviceId, events = {}) {
        this.net = net;
        this.clock = clock;
        this.signer = signer;
        this.deviceInfo = deviceInfo;
        this.serverUrl = serverUrl;
        this.deviceId = deviceId;
        this.events = events;
    }
    start() {
        this.stopped = false;
        this.connectWs();
        // Retry WS periodically if in polling mode or disconnected
        this.periodicWsRetryTimer = setInterval(() => {
            if (this.stopped)
                return;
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
                        try {
                            socket.close();
                        }
                        catch { }
                    };
                }
                else if (socket.readyState === 1 /* OPEN */) {
                    socket.close();
                }
            }
            catch { }
        }
        this.connected = false;
    }
    isConnected() {
        return this.connected;
    }
    getMode() {
        return this.mode;
    }
    connectWs() {
        if (this.stopped)
            return;
        const wsUrl = this.serverUrl.replace(/^http/, 'ws') + '/ws/player';
        try {
            this.ws = this.net.createWebSocket(wsUrl, WS_SUBPROTOCOL);
        }
        catch {
            this.handleWsFailure();
            return;
        }
        this.ws.onopen = async () => {
            if (this.stopped) {
                try {
                    this.ws?.close();
                }
                catch { }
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
        this.ws.onmessage = (event) => {
            if (this.stopped)
                return;
            try {
                const envelope = JSON.parse(event.data.toString());
                this.handleWsMessage(envelope);
            }
            catch { }
        };
        this.ws.onclose = () => {
            if (this.stopped)
                return;
            this.connected = false;
            this.events.onStateChange?.(this.mode, false);
            this.handleWsFailure();
        };
        this.ws.onerror = () => {
            if (this.stopped)
                return;
            this.connected = false;
        };
    }
    async sendHello() {
        const ts = this.clock.getCorrectedTimeMs();
        const nonce = `hello-nonce-${Date.now()}`;
        const stringToSign = `${this.deviceId}\n${ts}\n${nonce}`;
        const sig = await this.signer['keyStore'].signP1363(stringToSign);
        const helloPayload = {
            device_id: this.deviceId,
            ts,
            nonce,
            sig,
            player_version: this.deviceInfo.getAppVersion(),
            platform: this.deviceInfo.getPlatform(),
            mode: this.deviceInfo.getMode(),
            capabilities: this.deviceInfo.getCapabilities()
        };
        const envelope = {
            v: 1,
            t: 'hello',
            id: `msg-${Date.now()}`,
            ts,
            p: helloPayload
        };
        this.ws.send(JSON.stringify(envelope));
    }
    handleWsMessage(envelope) {
        const { t, p, id } = envelope;
        if (t === 'welcome') {
            this.events.onWelcome?.(p);
        }
        else if (t === 'manifest_changed' || t === 'manifest.changed') {
            this.events.onManifestChanged?.(p?.version);
            // Reply ack
            this.sendWsMessage('ack', { server_time: this.clock.getCorrectedTimeMs() }, id);
        }
        else if (t === 'cmd' || t.startsWith('cmd.')) {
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
            }
            else {
                console.warn('Command signature verification failed for:', t);
            }
        }
        else if (t === 'ack') {
            if (p?.server_time) {
                this.clock.updateFromServerTime(p.server_time);
            }
        }
    }
    sendWsMessage(t, p, ackId) {
        if (this.ws && this.connected && !this.stopped) {
            const envelope = {
                v: 1,
                t,
                id: ackId || `msg-${Date.now()}`,
                ts: this.clock.getCorrectedTimeMs(),
                p
            };
            this.ws.send(JSON.stringify(envelope));
        }
    }
    handleWsFailure() {
        if (this.stopped)
            return;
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
        if (this.reconnectTimer)
            clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
            if (this.stopped)
                return;
            this.connectWs();
        }, delayMs);
    }
    startPollingFallback() {
        if (this.stopped)
            return;
        this.events.onStateChange?.('polling', true);
        if (this.pollingTimer)
            clearInterval(this.pollingTimer);
        // Poll every 30 seconds
        this.pollingTimer = setInterval(async () => {
            if (this.stopped)
                return;
            this.events.onManifestChanged?.('polling_check');
        }, 30000);
    }
    tryRestoreWs() {
        if (this.stopped)
            return;
        if (this.pollingTimer) {
            clearInterval(this.pollingTimer);
            this.pollingTimer = null;
        }
        this.mode = 'ws';
        this.wsFailures = 0;
        this.connectWs();
    }
}
//# sourceMappingURL=connection.js.map