import { existsSync, readFileSync } from 'node:fs';
import { safeJoin } from '../security/safe-join.js';
import { ensureSecureDir, hashDeviceToken, writeSecureFile } from '../security/secrets.js';
import type {
  User,
  Session,
  Screen,
  ScreenGroup,
  Playlist,
  PlaylistItem,
  Device,
  Pairing,
  MediaItem,
  NonceRecord,
  EventRecord,
  ProofOfPlayRecord,
  AuditRecord,
  PendingCommand
} from './types.js';

export class Database {
  users = new Map<string, User>();
  sessions = new Map<string, Session>();
  screens = new Map<string, Screen>();
  groups = new Map<string, ScreenGroup>();
  playlists = new Map<string, Playlist>();
  devices = new Map<string, Device>();
  pairings = new Map<string, Pairing>();
  media = new Map<string, MediaItem>();
  nonces = new Map<string, NonceRecord>(); // key: `${deviceId}:${nonce}`
  events: EventRecord[] = [];
  proofOfPlay: ProofOfPlayRecord[] = [];
  auditLogs: AuditRecord[] = [];
  signingKeys = new Map<string, any>();
  pendingCommands = new Map<string, PendingCommand>();

  private dbFilePath?: string;

  constructor(storageDir?: string) {
    this.initDefaults();
    if (storageDir) {
      try {
        // SV-15 / SEC-T11: direktori data wajib 0700
        ensureSecureDir(storageDir);
        this.dbFilePath = safeJoin(storageDir, 'db.json');
        this.loadFromDisk();
      } catch (err) {
        console.warn('Failed to initialize database storage path:', err);
      }
    }
  }

  private loadFromDisk() {
    if (!this.dbFilePath || !existsSync(this.dbFilePath)) return;
    let migratedPlaintextTokens = false;
    try {
      const content = readFileSync(this.dbFilePath, 'utf-8');
      const data = JSON.parse(content);
      if (Array.isArray(data.users)) for (const u of data.users) this.users.set(u.id, u);
      if (Array.isArray(data.screens)) for (const s of data.screens) this.screens.set(s.id, s);
      if (Array.isArray(data.groups)) for (const g of data.groups) this.groups.set(g.id, g);
      if (Array.isArray(data.playlists)) for (const p of data.playlists) this.playlists.set(p.id, p);
      if (Array.isArray(data.devices)) {
        for (const d of data.devices) {
          // SV-15 / SC-15: migrasikan token perangkat plaintext lama menjadi token_hash dan hapus raw_token
          if (d.raw_token) {
            if (!d.token_hash) {
              d.token_hash = hashDeviceToken(String(d.raw_token));
            }
            delete d.raw_token;
            migratedPlaintextTokens = true;
          }
          this.devices.set(d.id, d);
        }
      }
      if (Array.isArray(data.pairings)) {
        for (const p of data.pairings) {
          if (p.device_token) {
            delete p.device_token;
            migratedPlaintextTokens = true;
          }
          this.pairings.set(p.id, p);
        }
      }
      if (Array.isArray(data.media)) for (const m of data.media) this.media.set(m.id, m);
      if (Array.isArray(data.auditLogs)) this.auditLogs = data.auditLogs;
      if (migratedPlaintextTokens) {
        this.persist();
      }
    } catch (err) {
      console.warn('Failed to load db.json from disk:', err);
    }
  }

  private persist() {
    if (!this.dbFilePath) return;
    try {
      // SV-15 / SEC-T11: pastikan tidak pernah menulis raw_token atau pairing.device_token plaintext ke disk
      const sanitizedDevices = Array.from(this.devices.values()).map((d) => {
        const { raw_token: _ignored, ...rest } = d;
        return rest;
      });
      const sanitizedPairings = Array.from(this.pairings.values()).map((p) => {
        const { device_token: _ignored, ...rest } = p;
        return rest;
      });
      const data = {
        users: Array.from(this.users.values()),
        screens: Array.from(this.screens.values()),
        groups: Array.from(this.groups.values()),
        playlists: Array.from(this.playlists.values()),
        devices: sanitizedDevices,
        pairings: sanitizedPairings,
        media: Array.from(this.media.values()),
        auditLogs: this.auditLogs.slice(-200)
      };
      // SV-15 / SEC-T11: tulis db.json dengan izin ketat 0600
      writeSecureFile(this.dbFilePath, JSON.stringify(data, null, 2));
    } catch (err) {
      console.warn('Failed to persist db.json:', err);
    }
  }

  private initDefaults() {
    const defaultGroup: ScreenGroup = {
      id: 'group-lobby',
      name: 'Lobby & Resepsionis',
      description: 'Layar-layar yang berada di area lobby gedung',
      playlist_id: null,
      created_at: Date.now()
    };
    this.groups.set(defaultGroup.id, defaultGroup);

    const defaultScreen: Screen = {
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
  getUserByUsername(username: string): User | undefined {
    for (const u of this.users.values()) {
      if (u.username === username) return u;
    }
    return undefined;
  }

  getUserById(id: string): User | undefined {
    return this.users.get(id);
  }

  saveUser(user: User): void {
    this.users.set(user.id, user);
    this.persist();
  }

  listUsers(): User[] {
    return Array.from(this.users.values());
  }

  deleteUser(id: string): void {
    this.users.delete(id);
    this.persist();
  }

  // Sessions
  createSession(session: Session): void {
    this.sessions.set(session.id, session);
  }

  getSession(id: string): Session | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (s.expires_at < Date.now()) {
      this.sessions.delete(id);
      return undefined;
    }
    return s;
  }

  deleteSession(id: string): void {
    this.sessions.delete(id);
  }

  // Screens
  getScreenById(id: string): Screen | undefined {
    return this.screens.get(id);
  }

  getScreenByDeviceId(deviceId: string): Screen | undefined {
    for (const s of this.screens.values()) {
      if (s.device_id === deviceId) return s;
    }
    return undefined;
  }

  listScreens(): Screen[] {
    return Array.from(this.screens.values());
  }

  saveScreen(screen: Screen): void {
    this.screens.set(screen.id, screen);
    this.persist();
  }

  deleteScreen(id: string): void {
    this.screens.delete(id);
    this.persist();
  }

  // Groups
  getGroupById(id: string): ScreenGroup | undefined {
    return this.groups.get(id);
  }

  listGroups(): ScreenGroup[] {
    return Array.from(this.groups.values());
  }

  saveGroup(group: ScreenGroup): void {
    this.groups.set(group.id, group);
    this.persist();
  }

  deleteGroup(id: string): void {
    this.groups.delete(id);
    for (const s of this.screens.values()) {
      if (s.group_id === id) {
        s.group_id = null;
      }
    }
    this.persist();
  }

  // Playlists
  getPlaylistById(id: string): Playlist | undefined {
    return this.playlists.get(id);
  }

  listPlaylists(): Playlist[] {
    return Array.from(this.playlists.values());
  }

  savePlaylist(playlist: Playlist): void {
    this.playlists.set(playlist.id, playlist);
    this.persist();
  }

  deletePlaylist(id: string): void {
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
  getDeviceById(id: string): Device | undefined {
    return this.devices.get(id);
  }

  saveDevice(device: Device): void {
    this.devices.set(device.id, device);
    this.persist();
  }

  // Pairings
  savePairing(pairing: Pairing): void {
    this.pairings.set(pairing.id, pairing);
    this.persist();
  }

  getPairingByCode(code: string): Pairing | undefined {
    const norm = code.trim().toUpperCase();
    for (const p of this.pairings.values()) {
      if (p.code.toUpperCase() === norm) return p;
    }
    return undefined;
  }

  getPairingByQrToken(qrToken: string): Pairing | undefined {
    for (const p of this.pairings.values()) {
      if (p.qr_token === qrToken) return p;
    }
    return undefined;
  }

  getPairingByPollToken(pollToken: string): Pairing | undefined {
    for (const p of this.pairings.values()) {
      if (p.poll_token === pollToken) return p;
    }
    return undefined;
  }

  getPairingByDeviceId(deviceId: string): Pairing | undefined {
    for (const p of this.pairings.values()) {
      if (p.device_id === deviceId) return p;
    }
    return undefined;
  }

  // Nonces (anti-replay)
  hasNonce(deviceId: string, nonce: string): boolean {
    const key = `${deviceId}:${nonce}`;
    const record = this.nonces.get(key);
    if (!record) return false;
    if (record.expires_at < Date.now()) {
      this.nonces.delete(key);
      return false;
    }
    return true;
  }

  saveNonce(deviceId: string, nonce: string, expiresAt: number): void {
    const key = `${deviceId}:${nonce}`;
    this.nonces.set(key, { device_id: deviceId, nonce, expires_at: expiresAt });
  }

  cleanExpiredNonces(): void {
    const now = Date.now();
    for (const [k, v] of this.nonces.entries()) {
      if (v.expires_at < now) {
        this.nonces.delete(k);
      }
    }
  }

  // Media
  getMediaById(id: string): MediaItem | undefined {
    const direct = this.media.get(id);
    if (direct) return direct;
    for (const m of this.media.values()) {
      if (m.sha256 === id) return m;
    }
    return undefined;
  }

  listMedia(): MediaItem[] {
    return Array.from(this.media.values());
  }

  saveMedia(item: MediaItem): void {
    this.media.set(item.id, item);
    this.persist();
  }

  deleteMedia(id: string): void {
    this.media.delete(id);
    this.persist();
  }

  // Events
  saveEvent(event: EventRecord): void {
    this.events.push(event);
    if (this.events.length > 5000) {
      this.events.shift();
    }
  }

  listEvents(deviceId?: string): EventRecord[] {
    if (deviceId) {
      return this.events.filter((e) => e.device_id === deviceId);
    }
    return [...this.events];
  }

  // Proof of Play
  saveProofOfPlay(record: ProofOfPlayRecord): void {
    this.proofOfPlay.push(record);
  }

  listProofOfPlay(screenId?: string): ProofOfPlayRecord[] {
    if (screenId) {
      return this.proofOfPlay.filter((p) => p.screen_id === screenId);
    }
    return [...this.proofOfPlay];
  }

  // Audit
  saveAudit(record: AuditRecord): void {
    this.auditLogs.push(record);
  }

  listAudit(): AuditRecord[] {
    return [...this.auditLogs];
  }

  // Pending Commands
  savePendingCommand(cmd: PendingCommand): void {
    this.pendingCommands.set(cmd.id, cmd);
  }

  getPendingCommandsForDevice(deviceId: string): PendingCommand[] {
    const list: PendingCommand[] = [];
    for (const c of this.pendingCommands.values()) {
      if (c.device_id === deviceId && !c.delivered_at) {
        list.push(c);
      }
    }
    return list;
  }

  markCommandDelivered(id: string): void {
    const c = this.pendingCommands.get(id);
    if (c) {
      c.delivered_at = Date.now();
    }
  }
}
