import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export class Database {
    users = new Map();
    sessions = new Map();
    screens = new Map();
    groups = new Map();
    playlists = new Map();
    devices = new Map();
    pairings = new Map();
    media = new Map();
    nonces = new Map(); // key: `${deviceId}:${nonce}`
    events = [];
    proofOfPlay = [];
    auditLogs = [];
    signingKeys = new Map();
    pendingCommands = new Map();
    dbFilePath;
    constructor(storageDir) {
        this.initDefaults();
        if (storageDir) {
            try {
                if (!existsSync(storageDir)) {
                    mkdirSync(storageDir, { recursive: true });
                }
                this.dbFilePath = join(storageDir, 'db.json');
                this.loadFromDisk();
            }
            catch (err) {
                console.warn('Failed to initialize database storage path:', err);
            }
        }
    }
    loadFromDisk() {
        if (!this.dbFilePath || !existsSync(this.dbFilePath))
            return;
        try {
            const content = readFileSync(this.dbFilePath, 'utf-8');
            const data = JSON.parse(content);
            if (Array.isArray(data.users))
                for (const u of data.users)
                    this.users.set(u.id, u);
            if (Array.isArray(data.screens))
                for (const s of data.screens)
                    this.screens.set(s.id, s);
            if (Array.isArray(data.groups))
                for (const g of data.groups)
                    this.groups.set(g.id, g);
            if (Array.isArray(data.playlists))
                for (const p of data.playlists)
                    this.playlists.set(p.id, p);
            if (Array.isArray(data.devices))
                for (const d of data.devices)
                    this.devices.set(d.id, d);
            if (Array.isArray(data.pairings))
                for (const p of data.pairings)
                    this.pairings.set(p.id, p);
            if (Array.isArray(data.media))
                for (const m of data.media)
                    this.media.set(m.id, m);
            if (Array.isArray(data.auditLogs))
                this.auditLogs = data.auditLogs;
        }
        catch (err) {
            console.warn('Failed to load db.json from disk:', err);
        }
    }
    persist() {
        if (!this.dbFilePath)
            return;
        try {
            const data = {
                users: Array.from(this.users.values()),
                screens: Array.from(this.screens.values()),
                groups: Array.from(this.groups.values()),
                playlists: Array.from(this.playlists.values()),
                devices: Array.from(this.devices.values()),
                pairings: Array.from(this.pairings.values()),
                media: Array.from(this.media.values()),
                auditLogs: this.auditLogs.slice(-200)
            };
            writeFileSync(this.dbFilePath, JSON.stringify(data, null, 2), 'utf-8');
        }
        catch (err) {
            console.warn('Failed to persist db.json:', err);
        }
    }
    initDefaults() {
        const defaultGroup = {
            id: 'group-lobby',
            name: 'Lobby & Resepsionis',
            description: 'Layar-layar yang berada di area lobby gedung',
            playlist_id: null,
            created_at: Date.now()
        };
        this.groups.set(defaultGroup.id, defaultGroup);
        const defaultScreen = {
            id: 'screen-lobby-01',
            name: 'Layar Utama Lobby',
            group_id: defaultGroup.id,
            group_key: 'lobby',
            playlist_id: null,
            orientation: 'landscape',
            timezone: 'Asia/Jakarta',
            critical: false,
            status: 'offline',
            policy: {
                domain_allowlist: ['*'],
                heartbeat_s: 30,
                download_parallel: 2,
                download_window: null,
                volume: 80,
                free_space_min: '10%'
            },
            pin_verifier: {
                alg: 'pbkdf2-sha256',
                iter: 600000,
                salt: 'initial-salt',
                hash: 'initial-hash'
            },
            created_at: Date.now()
        };
        this.screens.set(defaultScreen.id, defaultScreen);
    }
    // Users
    getUserByUsername(username) {
        for (const u of this.users.values()) {
            if (u.username === username)
                return u;
        }
        return undefined;
    }
    getUserById(id) {
        return this.users.get(id);
    }
    saveUser(user) {
        this.users.set(user.id, user);
        this.persist();
    }
    listUsers() {
        return Array.from(this.users.values());
    }
    deleteUser(id) {
        this.users.delete(id);
        this.persist();
    }
    // Sessions
    createSession(session) {
        this.sessions.set(session.id, session);
    }
    getSession(id) {
        const s = this.sessions.get(id);
        if (!s)
            return undefined;
        if (s.expires_at < Date.now()) {
            this.sessions.delete(id);
            return undefined;
        }
        return s;
    }
    deleteSession(id) {
        this.sessions.delete(id);
    }
    // Screens
    getScreenById(id) {
        return this.screens.get(id);
    }
    getScreenByDeviceId(deviceId) {
        for (const s of this.screens.values()) {
            if (s.device_id === deviceId)
                return s;
        }
        return undefined;
    }
    listScreens() {
        return Array.from(this.screens.values());
    }
    saveScreen(screen) {
        this.screens.set(screen.id, screen);
        this.persist();
    }
    deleteScreen(id) {
        this.screens.delete(id);
        this.persist();
    }
    // Groups
    getGroupById(id) {
        return this.groups.get(id);
    }
    listGroups() {
        return Array.from(this.groups.values());
    }
    saveGroup(group) {
        this.groups.set(group.id, group);
        this.persist();
    }
    deleteGroup(id) {
        this.groups.delete(id);
        for (const s of this.screens.values()) {
            if (s.group_id === id) {
                s.group_id = null;
            }
        }
        this.persist();
    }
    // Playlists
    getPlaylistById(id) {
        return this.playlists.get(id);
    }
    listPlaylists() {
        return Array.from(this.playlists.values());
    }
    savePlaylist(playlist) {
        this.playlists.set(playlist.id, playlist);
        this.persist();
    }
    deletePlaylist(id) {
        this.playlists.delete(id);
        for (const g of this.groups.values()) {
            if (g.playlist_id === id) {
                g.playlist_id = null;
            }
        }
        for (const s of this.screens.values()) {
            if (s.playlist_id === id) {
                s.playlist_id = null;
            }
        }
        this.persist();
    }
    // Devices
    getDeviceById(id) {
        return this.devices.get(id);
    }
    saveDevice(device) {
        this.devices.set(device.id, device);
        this.persist();
    }
    // Pairings
    savePairing(pairing) {
        this.pairings.set(pairing.id, pairing);
        this.persist();
    }
    getPairingByCode(code) {
        const norm = code.trim().toUpperCase();
        for (const p of this.pairings.values()) {
            if (p.code.toUpperCase() === norm)
                return p;
        }
        return undefined;
    }
    getPairingByQrToken(qrToken) {
        for (const p of this.pairings.values()) {
            if (p.qr_token === qrToken)
                return p;
        }
        return undefined;
    }
    getPairingByPollToken(pollToken) {
        for (const p of this.pairings.values()) {
            if (p.poll_token === pollToken)
                return p;
        }
        return undefined;
    }
    getPairingByDeviceId(deviceId) {
        for (const p of this.pairings.values()) {
            if (p.device_id === deviceId)
                return p;
        }
        return undefined;
    }
    // Nonces (anti-replay)
    hasNonce(deviceId, nonce) {
        const key = `${deviceId}:${nonce}`;
        const record = this.nonces.get(key);
        if (!record)
            return false;
        if (record.expires_at < Date.now()) {
            this.nonces.delete(key);
            return false;
        }
        return true;
    }
    saveNonce(deviceId, nonce, expiresAt) {
        const key = `${deviceId}:${nonce}`;
        this.nonces.set(key, { device_id: deviceId, nonce, expires_at: expiresAt });
    }
    cleanExpiredNonces() {
        const now = Date.now();
        for (const [k, v] of this.nonces.entries()) {
            if (v.expires_at < now) {
                this.nonces.delete(k);
            }
        }
    }
    // Media
    getMediaById(id) {
        const direct = this.media.get(id);
        if (direct)
            return direct;
        for (const m of this.media.values()) {
            if (m.sha256 === id)
                return m;
        }
        return undefined;
    }
    listMedia() {
        return Array.from(this.media.values());
    }
    saveMedia(item) {
        this.media.set(item.id, item);
        this.persist();
    }
    deleteMedia(id) {
        this.media.delete(id);
        this.persist();
    }
    // Events
    saveEvent(event) {
        this.events.push(event);
        if (this.events.length > 5000) {
            this.events.shift();
        }
    }
    listEvents(deviceId) {
        if (deviceId) {
            return this.events.filter((e) => e.device_id === deviceId);
        }
        return [...this.events];
    }
    // Proof of Play
    saveProofOfPlay(record) {
        this.proofOfPlay.push(record);
    }
    listProofOfPlay(screenId) {
        if (screenId) {
            return this.proofOfPlay.filter((p) => p.screen_id === screenId);
        }
        return [...this.proofOfPlay];
    }
    // Audit
    saveAudit(record) {
        this.auditLogs.push(record);
    }
    listAudit() {
        return [...this.auditLogs];
    }
    // Pending Commands
    savePendingCommand(cmd) {
        this.pendingCommands.set(cmd.id, cmd);
    }
    getPendingCommandsForDevice(deviceId) {
        const list = [];
        for (const c of this.pendingCommands.values()) {
            if (c.device_id === deviceId && !c.delivered_at) {
                list.push(c);
            }
        }
        return list;
    }
    markCommandDelivered(id) {
        const c = this.pendingCommands.get(id);
        if (c) {
            c.delivered_at = Date.now();
        }
    }
}
//# sourceMappingURL=database.js.map