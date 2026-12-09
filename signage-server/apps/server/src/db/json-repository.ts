import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import { basename } from 'node:path';
import { safeJoin, safeJoinExistingFile } from '../security/safe-join.js';
import { ensureSecureDir, hashDeviceToken } from '../security/secrets.js';
import { sealAuditRecord } from '../security/audit-chain.js';
import type { MaybePromise, Repository, RepositoryOptions } from './repository.js';
import type {
  User,
  Session,
  Screen,
  ScreenGroup,
  Playlist,
  Device,
  Pairing,
  MediaItem,
  NonceRecord,
  EventRecord,
  ProofOfPlayRecord,
  AuditRecord,
  PendingCommand,
  SigningKeyRecord
} from './types.js';

const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024; // 2 MiB (SV-13)
const DEFAULT_FLUSH_DEBOUNCE_MS = 500;

function fsyncPath(filePath: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    fsyncSync(fd);
  } catch {
    // Abaikan hanya pada sistem berkas/OS yang tidak mendukung fsync pada target ini
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function writeAtomicSecureBytes(targetPath: string, data: Buffer, parentDir: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) break;
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // ignore non-POSIX
    }
    renameSync(tmpPath, targetPath);
    try {
      chmodSync(targetPath, 0o600);
    } catch {
      // ignore non-POSIX
    }
    fsyncPath(parentDir);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function sanitizeScreenIdForFile(screenId: string): string {
  const clean = String(screenId || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  return clean || 'screen';
}

function decodeScreenshotData(raw: string): { buffer: Buffer; mime: string } | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const dataUrlMatch = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  let base64Body: string;
  let mime = 'image/jpeg';
  if (dataUrlMatch) {
    mime = dataUrlMatch[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : dataUrlMatch[1].toLowerCase();
    base64Body = dataUrlMatch[2].replace(/\s+/g, '');
  } else {
    base64Body = trimmed.replace(/\s+/g, '');
  }
  const buffer = Buffer.from(base64Body, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_SCREENSHOT_BYTES) {
    return null;
  }
  return { buffer, mime };
}

function isValidDbSnapshot(data: unknown): data is Record<string, any> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }
  const obj = data as Record<string, unknown>;
  const arrayKeys = ['users', 'screens', 'groups', 'playlists', 'devices', 'pairings', 'media', 'auditLogs'];
  let hasAtLeastOneExpectedKey = false;
  for (const key of arrayKeys) {
    if (key in obj) {
      hasAtLeastOneExpectedKey = true;
      if (!Array.isArray(obj[key])) return false;
    }
  }
  return hasAtLeastOneExpectedKey;
}

export class JsonRepository implements Repository {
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
  signingKeys = new Map<string, SigningKeyRecord>();
  pendingCommands = new Map<string, PendingCommand>();

  private storageDir?: string;
  private dbFilePath?: string;
  private bakFilePath?: string;
  private sessionsFilePath?: string;
  private noncesFilePath?: string;
  private pendingCommandsFilePath?: string;
  private screenshotsDir?: string;

  private dirty = false;
  private closed = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushCount = 0;
  private readonly debounceMs: number;

  constructor(storageDir?: string, options?: RepositoryOptions) {
    this.debounceMs = options?.debounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
    this.initDefaults();
    if (storageDir) {
      // SV-15 / SEC-T11: direktori data wajib 0700
      ensureSecureDir(storageDir);
      this.storageDir = storageDir;
      this.dbFilePath = safeJoin(storageDir, 'db.json');
      this.bakFilePath = safeJoin(storageDir, 'db.json.bak');
      this.sessionsFilePath = safeJoin(storageDir, 'sessions.json');
      this.noncesFilePath = safeJoin(storageDir, 'nonces.json');
      this.pendingCommandsFilePath = safeJoin(storageDir, 'pending-commands.json');
      this.screenshotsDir = safeJoin(storageDir, 'screenshots');
      this.loadFromDisk();
      this.loadSessionsFromDisk();
      this.loadNoncesFromDisk();
      this.loadPendingCommandsFromDisk();
    }
  }

  private parseSnapshotFile(filePath: string): Record<string, any> {
    const content = readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(content);
    if (!isValidDbSnapshot(parsed)) {
      throw new Error(`Struktur JSON tidak valid pada ${filePath}`);
    }
    return parsed;
  }

  private applySnapshot(data: Record<string, any>): boolean {
    let needsMigrationFlush = false;

    if (Array.isArray(data.users)) {
      this.users.clear();
      for (const u of data.users) this.users.set(u.id, u);
    }
    if (Array.isArray(data.groups)) {
      this.groups.clear();
      for (const g of data.groups) this.groups.set(g.id, g);
    }
    if (Array.isArray(data.screens)) {
      this.screens.clear();
      for (const s of data.screens) {
        // S0-2: migrasi sekali — ekstrak `last_screenshot` base64 dari db.json lama ke berkas terpisah
        if (s.last_screenshot && typeof s.last_screenshot === 'string') {
          const savedPath = this.writeScreenshotFile(s.id, s.last_screenshot);
          if (savedPath) {
            s.last_screenshot_path = savedPath;
          }
          delete s.last_screenshot;
          needsMigrationFlush = true;
        }
        this.screens.set(s.id, s);
      }
    }
    if (Array.isArray(data.playlists)) {
      this.playlists.clear();
      for (const p of data.playlists) this.playlists.set(p.id, p);
    }
    if (Array.isArray(data.devices)) {
      this.devices.clear();
      for (const d of data.devices) {
        // SV-15 / SC-15: migrasikan token perangkat plaintext lama menjadi token_hash dan hapus raw_token
        if (d.raw_token) {
          if (!d.token_hash) {
            d.token_hash = hashDeviceToken(String(d.raw_token));
          }
          delete d.raw_token;
          needsMigrationFlush = true;
        }
        this.devices.set(d.id, d);
      }
    }
    if (Array.isArray(data.pairings)) {
      this.pairings.clear();
      for (const p of data.pairings) {
        if (p.device_token) {
          delete p.device_token;
          needsMigrationFlush = true;
        }
        this.pairings.set(p.id, p);
      }
    }
    if (Array.isArray(data.media)) {
      this.media.clear();
      for (const m of data.media) this.media.set(m.id, m);
    }
    if (Array.isArray(data.signingKeys)) {
      this.signingKeys.clear();
      for (const k of data.signingKeys) {
        if (k && k.kid) this.signingKeys.set(k.kid, k);
      }
    }
    if (Array.isArray(data.auditLogs)) {
      this.auditLogs = data.auditLogs;
    }

    return needsMigrationFlush;
  }

  private loadFromDisk(): void {
    if (!this.dbFilePath || !this.bakFilePath) return;

    const hasPrimary = existsSync(this.dbFilePath);
    const hasBackup = existsSync(this.bakFilePath);

    // Instalasi baru: belum ada db.json maupun db.json.bak → buat berkas awal 0600
    if (!hasPrimary && !hasBackup) {
      this.dirty = true;
      this.flush();
      return;
    }

    let primaryError: unknown = null;
    if (hasPrimary) {
      try {
        const data = this.parseSnapshotFile(this.dbFilePath);
        const migrated = this.applySnapshot(data);
        if (migrated) {
          this.dirty = true;
          this.flush();
        }
        return;
      } catch (err) {
        primaryError = err;
        console.warn('[S0-2] db.json utama rusak/tidak dapat dibaca, mencoba pemulihan dari db.json.bak:', err);
      }
    }

    if (hasBackup) {
      try {
        const bakData = this.parseSnapshotFile(this.bakFilePath);
        this.applySnapshot(bakData);
        console.warn('[S0-2] Pemulihan db.json dari db.json.bak berhasil; menulis ulang db.json utama.');
        this.dirty = true;
        this.flush();
        return;
      } catch (bakErr: any) {
        throw new Error(
          `[S0-2] Fatal: db.json dan db.json.bak keduanya rusak atau tidak dapat dibaca (${this.dbFilePath}). ` +
            `Primary: ${primaryError instanceof Error ? primaryError.message : String(primaryError)}; ` +
            `Backup: ${bakErr?.message || String(bakErr)}. Server menolak start untuk mencegah kehilangan data.`
        );
      }
    }

    throw new Error(
      `[S0-2] Fatal: db.json rusak dan tidak ada cadangan db.json.bak (${this.dbFilePath}): ` +
        `${primaryError instanceof Error ? primaryError.message : String(primaryError)}. Server menolak start.`
    );
  }

  /**
   * S0-2 / ARCHITECTURE §4.1:
   * `persist()` hanya menandai dirty dan menjadwalkan `flush()` ter-debounce 500 ms.
   * Heartbeat atau burst `saveScreen` tidak memaksa tulis sinkron setiap panggilan.
   */
  private persist(): void {
    if (!this.dbFilePath) return;
    this.dirty = true;
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flush();
      }, this.debounceMs);
      if (typeof this.flushTimer.unref === 'function') {
        this.flushTimer.unref();
      }
    }
  }

  /**
   * S0-2 / ARCHITECTURE §4.1:
   * Penulisan atomik: tmp (`0600`) → `fsync` → salin `db.json` lama ke `.bak` (`0600`) → `rename` → `fsync` direktori.
   */
  public flush(): boolean {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dbFilePath || !this.bakFilePath || !this.storageDir || !this.dirty) {
      return false;
    }

    // SV-15 / SEC-T11 / S0-2: pastikan tidak pernah menulis raw_token, pairing.device_token, atau base64 last_screenshot
    const sanitizedScreens = Array.from(this.screens.values()).map((s) => {
      const { last_screenshot: _ignoredBlob, ...rest } = s;
      return rest;
    });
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
      screens: sanitizedScreens,
      groups: Array.from(this.groups.values()),
      playlists: Array.from(this.playlists.values()),
      devices: sanitizedDevices,
      pairings: sanitizedPairings,
      media: Array.from(this.media.values()),
      signingKeys: Array.from(this.signingKeys.values()),
      auditLogs: this.auditLogs.slice(-200)
    };

    const payloadBytes = Buffer.from(JSON.stringify(data, null, 2), 'utf-8');
    const tmpPath = safeJoin(this.storageDir, `db.json.${process.pid}.tmp`);

    let fd: number | null = null;
    try {
      // 1. Tulis ke db.json.<pid>.tmp dengan izin 0600 + fsync
      fd = openSync(tmpPath, 'w', 0o600);
      let offset = 0;
      while (offset < payloadBytes.length) {
        const written = writeSync(fd, payloadBytes, offset, payloadBytes.length - offset);
        if (written <= 0) break;
        offset += written;
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // ignore non-POSIX
      }

      // 2. Salin db.json lama yang valid ke db.json.bak (izin 0600 + fsync)
      if (existsSync(this.dbFilePath)) {
        try {
          // Hanya salin ke .bak bila db.json lama valid (jangan timpa .bak sehat dengan berkas rusak)
          this.parseSnapshotFile(this.dbFilePath);
          copyFileSync(this.dbFilePath, this.bakFilePath);
          try {
            chmodSync(this.bakFilePath, 0o600);
          } catch {
            // ignore non-POSIX
          }
          fsyncPath(this.bakFilePath);
        } catch {
          // db.json saat ini sedang rusak (mis. saat pemulihan) — pertahankan .bak yang ada
        }
      }

      // 3. Rename atomik tmp -> db.json + fsync direktori
      renameSync(tmpPath, this.dbFilePath);
      try {
        chmodSync(this.dbFilePath, 0o600);
      } catch {
        // ignore non-POSIX
      }
      fsyncPath(this.storageDir);

      this.dirty = false;
      this.flushCount += 1;
      return true;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public getFlushCount(): number {
    return this.flushCount;
  }

  public withTransaction<T>(fn: (tx: Repository) => MaybePromise<T>): MaybePromise<T> {
    return fn(this);
  }

  public isHealthy(): boolean {
    if (this.closed) return false;
    if (this.storageDir) {
      try {
        accessSync(this.storageDir, fsConstants.R_OK | fsConstants.W_OK);
      } catch {
        return false;
      }
    }
    return true;
  }

  public close(): void {
    if (this.closed) return;
    try {
      this.flush();
    } finally {
      this.closed = true;
    }
  }

  private writeScreenshotFile(screenId: string, base64OrDataUrl: string): string | null {
    if (!this.screenshotsDir) return null;
    const decoded = decodeScreenshotData(base64OrDataUrl);
    if (!decoded) return null;

    ensureSecureDir(this.screenshotsDir);
    const safeName = `${sanitizeScreenIdForFile(screenId)}.jpg`;
    const targetPath = safeJoin(this.screenshotsDir, safeName);
    writeAtomicSecureBytes(targetPath, decoded.buffer, this.screenshotsDir);
    return targetPath;
  }

  /**
   * S0-2: Simpan screenshot layar ke `STORAGE_DIR/screenshots/<screen_id>.jpg` secara atomik (tmp+rename),
   * tidak pernah menyimpan blob base64 di `db.json`.
   */
  public saveScreenScreenshot(screenId: string, base64OrDataUrl: string, capturedAt = Date.now()): Screen | null {
    const screen = this.screens.get(screenId);
    if (!screen) return null;

    const savedPath = this.writeScreenshotFile(screenId, base64OrDataUrl);
    if (savedPath) {
      screen.last_screenshot_path = savedPath;
    }
    delete screen.last_screenshot;
    screen.last_screenshot_at = capturedAt;
    this.saveScreen(screen);
    return screen;
  }

  public readScreenScreenshotDataUrl(screenId: string): string | null {
    const screen = this.screens.get(screenId);
    if (!screen) return null;
    if (!this.screenshotsDir || !screen.last_screenshot_path) return null;

    const fileName = basename(screen.last_screenshot_path);
    const safePath = safeJoinExistingFile(this.screenshotsDir, fileName);
    if (!safePath) return null;

    try {
      const buf = readFileSync(safePath);
      const isPng =
        buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const mime = isPng ? 'image/png' : 'image/jpeg';
      return `data:${mime};base64,${buf.toString('base64')}`;
    } catch {
      return null;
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

  private loadSessionsFromDisk(): void {
    if (!this.sessionsFilePath || !existsSync(this.sessionsFilePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.sessionsFilePath, 'utf-8'));
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      this.sessions.clear();
      for (const s of parsed) {
        if (s && typeof s.id === 'string' && typeof s.expires_at === 'number' && s.expires_at >= now) {
          this.sessions.set(s.id, s);
        }
      }
    } catch (err) {
      console.warn('[S1-3] Gagal memuat sessions.json, memulai dengan sesi kosong:', err);
    }
  }

  private persistSessions(): void {
    if (!this.sessionsFilePath || !this.storageDir || this.closed) return;
    const now = Date.now();
    const active: Session[] = [];
    for (const [id, s] of this.sessions.entries()) {
      if (s.expires_at < now) {
        this.sessions.delete(id);
      } else {
        active.push(s);
      }
    }
    const bytes = Buffer.from(JSON.stringify(active, null, 2), 'utf-8');
    writeAtomicSecureBytes(this.sessionsFilePath, bytes, this.storageDir);
  }

  private loadPendingCommandsFromDisk(): void {
    if (!this.pendingCommandsFilePath || !existsSync(this.pendingCommandsFilePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.pendingCommandsFilePath, 'utf-8'));
      if (!Array.isArray(parsed)) return;
      this.pendingCommands.clear();
      for (const c of parsed) {
        if (c && typeof c.id === 'string' && !c.delivered_at) {
          this.pendingCommands.set(c.id, c);
        }
      }
    } catch (err) {
      console.warn('[S1-3] Gagal memuat pending-commands.json, memulai dengan antrean kosong:', err);
    }
  }

  private persistPendingCommands(): void {
    if (!this.pendingCommandsFilePath || !this.storageDir || this.closed) return;
    const undelivered: PendingCommand[] = [];
    for (const c of this.pendingCommands.values()) {
      if (!c.delivered_at) {
        undelivered.push(c);
      }
    }
    const bytes = Buffer.from(JSON.stringify(undelivered, null, 2), 'utf-8');
    writeAtomicSecureBytes(this.pendingCommandsFilePath, bytes, this.storageDir);
  }

  // Sessions
  createSession(session: Session): void {
    this.sessions.set(session.id, session);
    this.persistSessions();
  }

  getSession(id: string): Session | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (s.expires_at < Date.now()) {
      this.sessions.delete(id);
      this.persistSessions();
      return undefined;
    }
    return s;
  }

  listSessions(): Session[] {
    const now = Date.now();
    const list: Session[] = [];
    for (const s of this.sessions.values()) {
      if (s.expires_at >= now) {
        list.push(s);
      }
    }
    return list;
  }

  deleteSession(id: string): void {
    this.sessions.delete(id);
    this.persistSessions();
  }

  cleanExpiredSessions(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, s] of this.sessions.entries()) {
      if (s.expires_at < now) {
        this.sessions.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.persistSessions();
    }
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
    // S0-2: pastikan `saveScreen` tidak pernah menyimpan blob base64 ke memory/db.json dan selalu memakai debounce
    if (screen.last_screenshot && typeof screen.last_screenshot === 'string') {
      const savedPath = this.writeScreenshotFile(screen.id, screen.last_screenshot);
      if (savedPath) {
        screen.last_screenshot_path = savedPath;
      }
      delete screen.last_screenshot;
    }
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

  listDevices(): Device[] {
    return Array.from(this.devices.values());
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

  listPairings(): Pairing[] {
    return Array.from(this.pairings.values());
  }

  // Nonces (anti-replay, SK1-3 / SC-05: persisten 0600 agar tahan restart)
  private loadNoncesFromDisk(): void {
    if (!this.noncesFilePath || !existsSync(this.noncesFilePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.noncesFilePath, 'utf-8'));
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      this.nonces.clear();
      for (const n of parsed) {
        if (
          n &&
          typeof n.device_id === 'string' &&
          typeof n.nonce === 'string' &&
          typeof n.expires_at === 'number' &&
          n.expires_at >= now
        ) {
          this.nonces.set(`${n.device_id}:${n.nonce}`, n as NonceRecord);
        }
      }
    } catch {
      // Abaikan berkas nonce rusak dan mulai bersih
    }
  }

  private persistNonces(): void {
    if (!this.noncesFilePath || !this.storageDir) return;
    try {
      const now = Date.now();
      const active = Array.from(this.nonces.values()).filter((n) => n.expires_at >= now);
      writeAtomicSecureBytes(
        this.noncesFilePath,
        Buffer.from(JSON.stringify(active), 'utf-8'),
        this.storageDir
      );
    } catch {
      // ignore
    }
  }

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
    this.persistNonces();
  }

  cleanExpiredNonces(): void {
    const now = Date.now();
    let changed = false;
    for (const [k, v] of this.nonces.entries()) {
      if (v.expires_at < now) {
        this.nonces.delete(k);
        changed = true;
      }
    }
    if (changed) {
      this.persistNonces();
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

  // Audit (SK1-6 / SV-20: rantai hash SHA-256 tahan-ubah + redaksi otomatis SV-22)
  saveAudit(record: AuditRecord): void {
    const prevHash = this.auditLogs.length > 0 ? this.auditLogs[this.auditLogs.length - 1].entry_hash : null;
    const sealed = sealAuditRecord(record, prevHash);
    this.auditLogs.push(sealed);
    this.persist();
  }

  listAudit(): AuditRecord[] {
    return [...this.auditLogs];
  }

  // Signing Keys
  getSigningKey(kid: string): SigningKeyRecord | undefined {
    return this.signingKeys.get(kid);
  }

  saveSigningKey(key: SigningKeyRecord): void {
    this.signingKeys.set(key.kid, key);
    this.persist();
  }

  listSigningKeys(): SigningKeyRecord[] {
    return Array.from(this.signingKeys.values());
  }

  // Pending Commands
  savePendingCommand(cmd: PendingCommand): void {
    this.pendingCommands.set(cmd.id, cmd);
    this.persistPendingCommands();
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

  listPendingCommands(): PendingCommand[] {
    const list: PendingCommand[] = [];
    for (const c of this.pendingCommands.values()) {
      if (!c.delivered_at) {
        list.push(c);
      }
    }
    return list;
  }

  markCommandDelivered(id: string): void {
    const c = this.pendingCommands.get(id);
    if (c) {
      c.delivered_at = Date.now();
      this.persistPendingCommands();
    }
  }
}
