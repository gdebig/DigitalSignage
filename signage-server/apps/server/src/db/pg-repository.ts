import { Pool, type PoolConfig } from 'pg';
import {
  chmodSync,
  closeSync,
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
import { runPgMigrations, type PgClientLike, type PgPoolLike, type PgQueryable } from './migrations.js';
import type { MaybePromise, Repository } from './repository.js';
import type {
  User,
  Session,
  Screen,
  ScreenGroup,
  Playlist,
  Device,
  Pairing,
  MediaItem,
  EventRecord,
  ProofOfPlayRecord,
  AuditRecord,
  PendingCommand,
  SigningKeyRecord
} from './types.js';

const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
const VALID_PG_CHANNEL = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

function fsyncPath(filePath: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r');
    fsyncSync(fd);
  } catch {
    // abaikan pada FS yang tidak mendukung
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
    } catch {}
    renameSync(tmpPath, targetPath);
    try {
      chmodSync(targetPath, 0o600);
    } catch {}
    fsyncPath(parentDir);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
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
  if (buffer.length === 0 || buffer.length > MAX_SCREENSHOT_BYTES) return null;
  return { buffer, mime };
}

function toNum(v: unknown, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toOptNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseJson<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

export interface PgRepositoryOptions {
  connectionString?: string;
  poolConfig?: PoolConfig;
  pool?: PgPoolLike;
  storageDir?: string;
  migrationsDir?: string;
  autoSeedDefaults?: boolean;
}

/**
 * S1-2: Implementasi `Repository` berbasis PostgreSQL (`pg.Pool`) dengan migrasi berurutan,
 * transaksi ACID (`withTransaction`), `LISTEN/NOTIFY` opsional, dan penyimpanan screenshot eksternal.
 */
export class PgRepository implements Repository {
  private readonly pool: PgPoolLike;
  private readonly ownsPool: boolean;
  private readonly txClient?: PgClientLike;
  private readonly screenshotsDir?: string;
  private readonly migrationsDir?: string;
  private readonly autoSeedDefaults: boolean;
  private initialized = false;
  private closed = false;

  constructor(options: PgRepositoryOptions, txClient?: PgClientLike) {
    if (options.pool) {
      this.pool = options.pool;
      this.ownsPool = false;
    } else if (options.poolConfig || options.connectionString) {
      this.pool = new Pool(
        options.poolConfig ?? {
          connectionString: options.connectionString
        }
      ) as unknown as PgPoolLike;
      this.ownsPool = true;
    } else {
      throw new Error('PgRepository membutuhkan `connectionString`, `poolConfig`, atau `pool`');
    }

    this.txClient = txClient;
    this.migrationsDir = options.migrationsDir;
    this.autoSeedDefaults = options.autoSeedDefaults ?? true;
    if (options.storageDir) {
      ensureSecureDir(options.storageDir);
      this.screenshotsDir = safeJoin(options.storageDir, 'screenshots');
    }
  }

  private get q(): PgQueryable {
    return this.txClient ?? this.pool;
  }

  private get baseOptions(): PgRepositoryOptions {
    return {
      pool: this.pool,
      migrationsDir: this.migrationsDir,
      autoSeedDefaults: this.autoSeedDefaults
    };
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    await runPgMigrations(this.pool, this.migrationsDir);
    if (this.autoSeedDefaults) {
      await this.seedDefaultsIfEmpty();
    }
    this.initialized = true;
  }

  private async seedDefaultsIfEmpty(): Promise<void> {
    const existingScreens = await this.listScreens();
    if (existingScreens.length > 0) return;

    const now = Date.now();
    await this.q.query(
      `INSERT INTO screen_groups (id, name, description, playlist_id, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO NOTHING`,
      ['group-lobby', 'Lobby & Resepsionis', 'Layar-layar yang berada di area lobby gedung', null, now]
    );
    await this.q.query(
      `INSERT INTO screens (
        id, name, group_id, group_key, playlist_id, orientation, timezone, critical,
        device_id, status, last_heartbeat_at, capabilities, pin_verifier, policy,
        root_item_id, last_screenshot_path, last_screenshot_at, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT (id) DO NOTHING`,
      [
        'screen-lobby-01',
        'Layar Utama Lobby',
        'group-lobby',
        'lobby',
        null,
        'landscape',
        'Asia/Jakarta',
        false,
        null,
        'offline',
        null,
        null,
        JSON.stringify({
          alg: 'pbkdf2-sha256',
          iter: 600000,
          salt: 'initial-salt',
          hash: 'initial-hash'
        }),
        JSON.stringify({
          domain_allowlist: ['*'],
          heartbeat_s: 30,
          download_parallel: 2,
          download_window: null,
          volume: 80,
          free_space_min: '10%'
        }),
        null,
        null,
        null,
        now
      ]
    );
  }

  public async withTransaction<T>(fn: (tx: Repository) => MaybePromise<T>): Promise<T> {
    if (this.txClient) {
      return await fn(this);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const scoped = new PgRepository(this.baseOptions, client);
      (scoped as any).screenshotsDir = this.screenshotsDir;
      (scoped as any).initialized = true;
      const result = await fn(scoped);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  public async notify(channel: string, payload: string): Promise<void> {
    if (!VALID_PG_CHANNEL.test(channel)) {
      throw new Error(`Nama channel PostgreSQL tidak valid: "${channel}"`);
    }
    await this.q.query('SELECT pg_notify($1, $2)', [channel, payload]);
  }

  public async listen(
    channel: string,
    handler: (payload: string) => void
  ): Promise<() => Promise<void>> {
    if (!VALID_PG_CHANNEL.test(channel)) {
      throw new Error(`Nama channel PostgreSQL tidak valid: "${channel}"`);
    }
    const client = await this.pool.connect();
    const onNotification = (msg: { channel: string; payload?: string }) => {
      if (msg.channel === channel) {
        handler(msg.payload ?? '');
      }
    };
    client.on?.('notification', onNotification);
    await client.query(`LISTEN ${channel}`);

    let closed = false;
    return async () => {
      if (closed) return;
      closed = true;
      try {
        client.removeListener?.('notification', onNotification);
        await client.query(`UNLISTEN ${channel}`);
      } finally {
        client.release();
      }
    };
  }

  public async isHealthy(): Promise<boolean> {
    if (this.closed || !this.initialized) return false;
    try {
      await this.q.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  public flush(): boolean {
    // PostgreSQL menulis langsung secara ACID pada tiap query/transaksi
    return false;
  }

  public getFlushCount(): number {
    return 0;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsPool && !this.txClient) {
      await this.pool.end();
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

  public async saveScreenScreenshot(
    screenId: string,
    base64OrDataUrl: string,
    capturedAt = Date.now()
  ): Promise<Screen | null> {
    const screen = await this.getScreenById(screenId);
    if (!screen) return null;

    const savedPath = this.writeScreenshotFile(screenId, base64OrDataUrl);
    if (savedPath) {
      screen.last_screenshot_path = savedPath;
    }
    delete screen.last_screenshot;
    screen.last_screenshot_at = capturedAt;
    await this.saveScreen(screen);
    return screen;
  }

  public async readScreenScreenshotDataUrl(screenId: string): Promise<string | null> {
    const screen = await this.getScreenById(screenId);
    if (!screen || !this.screenshotsDir || !screen.last_screenshot_path) return null;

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

  // ---- Row Mappers ----
  private mapUser(row: any): User {
    const u: User = {
      id: row.id,
      username: row.username,
      password_hash: row.password_hash,
      role: row.role,
      totp_enabled: Boolean(row.totp_enabled),
      created_at: toNum(row.created_at)
    };
    if (row.name !== null && row.name !== undefined) u.name = row.name;
    if (row.email !== null && row.email !== undefined) u.email = row.email;
    if (row.allowed_groups !== null && row.allowed_groups !== undefined) {
      u.allowed_groups = parseJson<string[]>(row.allowed_groups, []);
    }
    if (row.totp_secret !== null && row.totp_secret !== undefined) u.totp_secret = row.totp_secret;
    return u;
  }

  private mapSession(row: any): Session {
    return {
      id: row.id,
      user_id: row.user_id,
      csrf_token: row.csrf_token,
      expires_at: toNum(row.expires_at)
    };
  }

  private mapGroup(row: any): ScreenGroup {
    const g: ScreenGroup = {
      id: row.id,
      name: row.name,
      playlist_id: row.playlist_id ?? null,
      created_at: toNum(row.created_at)
    };
    if (row.description !== null && row.description !== undefined) g.description = row.description;
    return g;
  }

  private mapPlaylist(row: any): Playlist {
    const p: Playlist = {
      id: row.id,
      name: row.name,
      items: parseJson(row.items, []),
      created_at: toNum(row.created_at),
      updated_at: toNum(row.updated_at)
    };
    if (row.description !== null && row.description !== undefined) p.description = row.description;
    return p;
  }

  private mapScreen(row: any): Screen {
    return {
      id: row.id,
      name: row.name,
      group_id: row.group_id ?? null,
      group_key: row.group_key ?? null,
      playlist_id: row.playlist_id ?? null,
      orientation: row.orientation,
      timezone: row.timezone,
      critical: Boolean(row.critical),
      device_id: row.device_id ?? null,
      status: row.status,
      last_heartbeat_at: toOptNum(row.last_heartbeat_at),
      capabilities: row.capabilities ? parseJson(row.capabilities, null) : null,
      pin_verifier: row.pin_verifier ? parseJson(row.pin_verifier, null) : null,
      policy: row.policy ? parseJson(row.policy, null) : null,
      root_item_id: row.root_item_id ?? null,
      last_screenshot_path: row.last_screenshot_path ?? null,
      last_screenshot_at: toOptNum(row.last_screenshot_at),
      diagnostics: row.diagnostics ? parseJson(row.diagnostics, null) : null,
      created_at: toNum(row.created_at)
    };
  }

  private mapDevice(row: any): Device {
    return {
      id: row.id,
      public_key: parseJson(row.public_key, {}),
      token_hash: row.token_hash ?? null,
      revoked_at: toOptNum(row.revoked_at),
      platform: row.platform,
      mode: row.mode,
      version: row.version,
      capabilities: parseJson(row.capabilities, {} as any),
      created_at: toNum(row.created_at)
    };
  }

  private mapPairing(row: any): Pairing {
    return {
      id: row.id,
      code: row.code,
      qr_token: row.qr_token,
      poll_token: row.poll_token,
      device_id: row.device_id,
      expires_at: toNum(row.expires_at),
      used: Boolean(row.used)
    };
  }

  private mapMedia(row: any): MediaItem {
    return {
      id: row.id,
      name: row.name,
      type: row.type,
      mime: row.mime,
      size: toNum(row.size),
      sha256: row.sha256,
      path: row.path,
      thumbnail_path: row.thumbnail_path ?? null,
      uploaded_by: row.uploaded_by ?? null,
      meta: parseJson(row.meta, {}),
      created_at: toNum(row.created_at)
    };
  }

  private mapEvent(row: any): EventRecord {
    return {
      id: row.id,
      device_id: row.device_id,
      kind: row.kind,
      detail: parseJson(row.detail, {}),
      ts: toNum(row.ts)
    };
  }

  private mapProofOfPlay(row: any): ProofOfPlayRecord {
    return {
      id: row.id,
      screen_id: row.screen_id,
      item_id: row.item_id,
      started_at: toNum(row.started_at),
      duration_s: toNum(row.duration_s)
    };
  }

  private mapAudit(row: any): AuditRecord {
    return {
      id: row.id,
      user_id: row.user_id,
      action: row.action,
      target_type: row.target_type,
      target_id: row.target_id,
      details: parseJson(row.details, {}),
      ts: toNum(row.ts)
    };
  }

  private mapSigningKey(row: any): SigningKeyRecord {
    const rec: SigningKeyRecord = {
      kid: row.kid,
      public_pem: row.public_pem,
      jwk: parseJson(row.jwk, {}),
      status: row.status,
      created_at: toNum(row.created_at)
    };
    if (row.enc_private !== null && row.enc_private !== undefined) rec.enc_private = row.enc_private;
    return rec;
  }

  private mapPendingCommand(row: any): PendingCommand {
    return {
      id: row.id,
      screen_id: row.screen_id,
      device_id: row.device_id,
      payload: parseJson(row.payload, {}),
      created_at: toNum(row.created_at),
      delivered_at: toOptNum(row.delivered_at)
    };
  }

  // ---- Users ----
  async getUserByUsername(username: string): Promise<User | undefined> {
    const res = await this.q.query('SELECT * FROM users WHERE username = $1', [username]);
    return res.rows[0] ? this.mapUser(res.rows[0]) : undefined;
  }

  async getUserById(id: string): Promise<User | undefined> {
    const res = await this.q.query('SELECT * FROM users WHERE id = $1', [id]);
    return res.rows[0] ? this.mapUser(res.rows[0]) : undefined;
  }

  async saveUser(user: User): Promise<void> {
    await this.q.query(
      `INSERT INTO users (id, username, password_hash, role, name, email, allowed_groups, totp_secret, totp_enabled, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (id) DO UPDATE SET
         username = EXCLUDED.username,
         password_hash = EXCLUDED.password_hash,
         role = EXCLUDED.role,
         name = EXCLUDED.name,
         email = EXCLUDED.email,
         allowed_groups = EXCLUDED.allowed_groups,
         totp_secret = EXCLUDED.totp_secret,
         totp_enabled = EXCLUDED.totp_enabled,
         created_at = EXCLUDED.created_at`,
      [
        user.id,
        user.username,
        user.password_hash,
        user.role,
        user.name ?? null,
        user.email ?? null,
        user.allowed_groups ? JSON.stringify(user.allowed_groups) : null,
        user.totp_secret ?? null,
        Boolean(user.totp_enabled),
        user.created_at
      ]
    );
  }

  async listUsers(): Promise<User[]> {
    const res = await this.q.query('SELECT * FROM users');
    return res.rows.map((r) => this.mapUser(r));
  }

  async deleteUser(id: string): Promise<void> {
    await this.q.query('DELETE FROM users WHERE id = $1', [id]);
  }

  // ---- Sessions ----
  async createSession(session: Session): Promise<void> {
    await this.q.query(
      `INSERT INTO sessions (id, user_id, csrf_token, expires_at)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         csrf_token = EXCLUDED.csrf_token,
         expires_at = EXCLUDED.expires_at`,
      [session.id, session.user_id, session.csrf_token, session.expires_at]
    );
  }

  async getSession(id: string): Promise<Session | undefined> {
    const res = await this.q.query('SELECT * FROM sessions WHERE id = $1', [id]);
    if (!res.rows[0]) return undefined;
    const session = this.mapSession(res.rows[0]);
    if (session.expires_at < Date.now()) {
      await this.deleteSession(id);
      return undefined;
    }
    return session;
  }

  async listSessions(): Promise<Session[]> {
    const res = await this.q.query('SELECT * FROM sessions');
    const now = Date.now();
    return res.rows.map((r) => this.mapSession(r)).filter((s) => s.expires_at >= now);
  }

  async deleteSession(id: string): Promise<void> {
    await this.q.query('DELETE FROM sessions WHERE id = $1', [id]);
  }

  async cleanExpiredSessions(): Promise<void> {
    await this.q.query('DELETE FROM sessions WHERE expires_at < $1', [Date.now()]);
  }

  // ---- Screens ----
  async getScreenById(id: string): Promise<Screen | undefined> {
    const res = await this.q.query('SELECT * FROM screens WHERE id = $1', [id]);
    return res.rows[0] ? this.mapScreen(res.rows[0]) : undefined;
  }

  async getScreenByDeviceId(deviceId: string): Promise<Screen | undefined> {
    const res = await this.q.query('SELECT * FROM screens WHERE device_id = $1', [deviceId]);
    return res.rows[0] ? this.mapScreen(res.rows[0]) : undefined;
  }

  async listScreens(): Promise<Screen[]> {
    const res = await this.q.query('SELECT * FROM screens');
    return res.rows.map((r) => this.mapScreen(r));
  }

  async saveScreen(screen: Screen): Promise<void> {
    if (screen.last_screenshot && typeof screen.last_screenshot === 'string') {
      const savedPath = this.writeScreenshotFile(screen.id, screen.last_screenshot);
      if (savedPath) {
        screen.last_screenshot_path = savedPath;
      }
      delete screen.last_screenshot;
    }
    await this.q.query(
      `INSERT INTO screens (
         id, name, group_id, group_key, playlist_id, orientation, timezone, critical,
         device_id, status, last_heartbeat_at, capabilities, pin_verifier, policy,
         root_item_id, last_screenshot_path, last_screenshot_at, diagnostics, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         group_id = EXCLUDED.group_id,
         group_key = EXCLUDED.group_key,
         playlist_id = EXCLUDED.playlist_id,
         orientation = EXCLUDED.orientation,
         timezone = EXCLUDED.timezone,
         critical = EXCLUDED.critical,
         device_id = EXCLUDED.device_id,
         status = EXCLUDED.status,
         last_heartbeat_at = EXCLUDED.last_heartbeat_at,
         capabilities = EXCLUDED.capabilities,
         pin_verifier = EXCLUDED.pin_verifier,
         policy = EXCLUDED.policy,
         root_item_id = EXCLUDED.root_item_id,
         last_screenshot_path = EXCLUDED.last_screenshot_path,
         last_screenshot_at = EXCLUDED.last_screenshot_at,
         diagnostics = EXCLUDED.diagnostics,
         created_at = EXCLUDED.created_at`,
      [
        screen.id,
        screen.name,
        screen.group_id ?? null,
        screen.group_key ?? null,
        screen.playlist_id ?? null,
        screen.orientation,
        screen.timezone,
        Boolean(screen.critical),
        screen.device_id ?? null,
        screen.status,
        screen.last_heartbeat_at ?? null,
        screen.capabilities ? JSON.stringify(screen.capabilities) : null,
        screen.pin_verifier ? JSON.stringify(screen.pin_verifier) : null,
        screen.policy ? JSON.stringify(screen.policy) : null,
        screen.root_item_id ?? null,
        screen.last_screenshot_path ?? null,
        screen.last_screenshot_at ?? null,
        screen.diagnostics ? JSON.stringify(screen.diagnostics) : null,
        screen.created_at
      ]
    );
  }

  async deleteScreen(id: string): Promise<void> {
    await this.q.query('DELETE FROM screens WHERE id = $1', [id]);
  }

  // ---- Groups ----
  async getGroupById(id: string): Promise<ScreenGroup | undefined> {
    const res = await this.q.query('SELECT * FROM screen_groups WHERE id = $1', [id]);
    return res.rows[0] ? this.mapGroup(res.rows[0]) : undefined;
  }

  async listGroups(): Promise<ScreenGroup[]> {
    const res = await this.q.query('SELECT * FROM screen_groups');
    return res.rows.map((r) => this.mapGroup(r));
  }

  async saveGroup(group: ScreenGroup): Promise<void> {
    await this.q.query(
      `INSERT INTO screen_groups (id, name, description, playlist_id, created_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         playlist_id = EXCLUDED.playlist_id,
         created_at = EXCLUDED.created_at`,
      [group.id, group.name, group.description ?? null, group.playlist_id ?? null, group.created_at]
    );
  }

  async deleteGroup(id: string): Promise<void> {
    await this.withTransaction(async (tx) => {
      const pgTx = tx as PgRepository;
      await pgTx.q.query('DELETE FROM screen_groups WHERE id = $1', [id]);
      await pgTx.q.query('UPDATE screens SET group_id = NULL WHERE group_id = $1', [id]);
    });
  }

  // ---- Playlists ----
  async getPlaylistById(id: string): Promise<Playlist | undefined> {
    const res = await this.q.query('SELECT * FROM playlists WHERE id = $1', [id]);
    return res.rows[0] ? this.mapPlaylist(res.rows[0]) : undefined;
  }

  async listPlaylists(): Promise<Playlist[]> {
    const res = await this.q.query('SELECT * FROM playlists');
    return res.rows.map((r) => this.mapPlaylist(r));
  }

  async savePlaylist(playlist: Playlist): Promise<void> {
    await this.q.query(
      `INSERT INTO playlists (id, name, description, items, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         items = EXCLUDED.items,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at`,
      [
        playlist.id,
        playlist.name,
        playlist.description ?? null,
        JSON.stringify(playlist.items ?? []),
        playlist.created_at,
        playlist.updated_at
      ]
    );
  }

  async deletePlaylist(id: string): Promise<void> {
    await this.withTransaction(async (tx) => {
      const pgTx = tx as PgRepository;
      await pgTx.q.query('DELETE FROM playlists WHERE id = $1', [id]);
      await pgTx.q.query('UPDATE screen_groups SET playlist_id = NULL WHERE playlist_id = $1', [id]);
      await pgTx.q.query('UPDATE screens SET playlist_id = NULL WHERE playlist_id = $1', [id]);
    });
  }

  // ---- Devices ----
  async getDeviceById(id: string): Promise<Device | undefined> {
    const res = await this.q.query('SELECT * FROM devices WHERE id = $1', [id]);
    return res.rows[0] ? this.mapDevice(res.rows[0]) : undefined;
  }

  async listDevices(): Promise<Device[]> {
    const res = await this.q.query('SELECT * FROM devices');
    return res.rows.map((r) => this.mapDevice(r));
  }

  async saveDevice(device: Device): Promise<void> {
    // SV-15 / SC-15: pastikan tidak pernah menyimpan raw_token plaintext; migrasikan ke token_hash bila ada
    const tokenHash =
      device.token_hash ?? (device.raw_token ? hashDeviceToken(String(device.raw_token)) : null);
    await this.q.query(
      `INSERT INTO devices (id, public_key, token_hash, revoked_at, platform, mode, version, capabilities, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (id) DO UPDATE SET
         public_key = EXCLUDED.public_key,
         token_hash = EXCLUDED.token_hash,
         revoked_at = EXCLUDED.revoked_at,
         platform = EXCLUDED.platform,
         mode = EXCLUDED.mode,
         version = EXCLUDED.version,
         capabilities = EXCLUDED.capabilities,
         created_at = EXCLUDED.created_at`,
      [
        device.id,
        JSON.stringify(device.public_key),
        tokenHash,
        device.revoked_at ?? null,
        device.platform,
        device.mode,
        device.version,
        JSON.stringify(device.capabilities),
        device.created_at
      ]
    );
  }

  // ---- Pairings ----
  async savePairing(pairing: Pairing): Promise<void> {
    await this.q.query(
      `INSERT INTO pairings (id, code, qr_token, poll_token, device_id, expires_at, used)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET
         code = EXCLUDED.code,
         qr_token = EXCLUDED.qr_token,
         poll_token = EXCLUDED.poll_token,
         device_id = EXCLUDED.device_id,
         expires_at = EXCLUDED.expires_at,
         used = EXCLUDED.used`,
      [
        pairing.id,
        pairing.code,
        pairing.qr_token,
        pairing.poll_token,
        pairing.device_id,
        pairing.expires_at,
        Boolean(pairing.used)
      ]
    );
  }

  async getPairingByCode(code: string): Promise<Pairing | undefined> {
    const norm = code.trim().toUpperCase();
    const res = await this.q.query('SELECT * FROM pairings WHERE UPPER(code) = $1', [norm]);
    return res.rows[0] ? this.mapPairing(res.rows[0]) : undefined;
  }

  async getPairingByQrToken(qrToken: string): Promise<Pairing | undefined> {
    const res = await this.q.query('SELECT * FROM pairings WHERE qr_token = $1', [qrToken]);
    return res.rows[0] ? this.mapPairing(res.rows[0]) : undefined;
  }

  async getPairingByPollToken(pollToken: string): Promise<Pairing | undefined> {
    const res = await this.q.query('SELECT * FROM pairings WHERE poll_token = $1', [pollToken]);
    return res.rows[0] ? this.mapPairing(res.rows[0]) : undefined;
  }

  async getPairingByDeviceId(deviceId: string): Promise<Pairing | undefined> {
    const res = await this.q.query('SELECT * FROM pairings WHERE device_id = $1', [deviceId]);
    return res.rows[0] ? this.mapPairing(res.rows[0]) : undefined;
  }

  async listPairings(): Promise<Pairing[]> {
    const res = await this.q.query('SELECT * FROM pairings');
    return res.rows.map((r) => this.mapPairing(r));
  }

  // ---- Nonces ----
  async hasNonce(deviceId: string, nonce: string): Promise<boolean> {
    const res = await this.q.query(
      'SELECT expires_at FROM nonces WHERE device_id = $1 AND nonce = $2',
      [deviceId, nonce]
    );
    if (!res.rows[0]) return false;
    const expiresAt = toNum(res.rows[0].expires_at);
    if (expiresAt < Date.now()) {
      await this.q.query('DELETE FROM nonces WHERE device_id = $1 AND nonce = $2', [deviceId, nonce]);
      return false;
    }
    return true;
  }

  async saveNonce(deviceId: string, nonce: string, expiresAt: number): Promise<void> {
    await this.q.query(
      `INSERT INTO nonces (device_id, nonce, expires_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (device_id, nonce) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [deviceId, nonce, expiresAt]
    );
  }

  async cleanExpiredNonces(): Promise<void> {
    await this.q.query('DELETE FROM nonces WHERE expires_at < $1', [Date.now()]);
  }

  // ---- Media ----
  async getMediaById(id: string): Promise<MediaItem | undefined> {
    const res = await this.q.query('SELECT * FROM media WHERE id = $1 OR sha256 = $1', [id]);
    return res.rows[0] ? this.mapMedia(res.rows[0]) : undefined;
  }

  async listMedia(): Promise<MediaItem[]> {
    const res = await this.q.query('SELECT * FROM media');
    return res.rows.map((r) => this.mapMedia(r));
  }

  async saveMedia(item: MediaItem): Promise<void> {
    await this.q.query(
      `INSERT INTO media (id, name, type, mime, size, sha256, path, thumbnail_path, uploaded_by, meta, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         type = EXCLUDED.type,
         mime = EXCLUDED.mime,
         size = EXCLUDED.size,
         sha256 = EXCLUDED.sha256,
         path = EXCLUDED.path,
         thumbnail_path = EXCLUDED.thumbnail_path,
         uploaded_by = EXCLUDED.uploaded_by,
         meta = EXCLUDED.meta,
         created_at = EXCLUDED.created_at`,
      [
        item.id,
        item.name,
        item.type,
        item.mime,
        item.size,
        item.sha256,
        item.path,
        item.thumbnail_path ?? null,
        item.uploaded_by ?? null,
        JSON.stringify(item.meta ?? {}),
        item.created_at
      ]
    );
  }

  async deleteMedia(id: string): Promise<void> {
    await this.q.query('DELETE FROM media WHERE id = $1', [id]);
  }

  // ---- Events ----
  async saveEvent(event: EventRecord): Promise<void> {
    await this.q.query(
      `INSERT INTO events (id, device_id, kind, detail, ts)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET
         device_id = EXCLUDED.device_id,
         kind = EXCLUDED.kind,
         detail = EXCLUDED.detail,
         ts = EXCLUDED.ts`,
      [event.id, event.device_id, event.kind, JSON.stringify(event.detail ?? {}), event.ts]
    );
  }

  async listEvents(deviceId?: string): Promise<EventRecord[]> {
    const res = deviceId
      ? await this.q.query('SELECT * FROM events WHERE device_id = $1 ORDER BY ts ASC', [deviceId])
      : await this.q.query('SELECT * FROM events ORDER BY ts ASC');
    return res.rows.map((r) => this.mapEvent(r));
  }

  // ---- Proof of Play ----
  async saveProofOfPlay(record: ProofOfPlayRecord): Promise<void> {
    await this.q.query(
      `INSERT INTO proof_of_play (id, screen_id, item_id, started_at, duration_s)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET
         screen_id = EXCLUDED.screen_id,
         item_id = EXCLUDED.item_id,
         started_at = EXCLUDED.started_at,
         duration_s = EXCLUDED.duration_s`,
      [record.id, record.screen_id, record.item_id, record.started_at, record.duration_s]
    );
  }

  async listProofOfPlay(screenId?: string): Promise<ProofOfPlayRecord[]> {
    const res = screenId
      ? await this.q.query(
          'SELECT * FROM proof_of_play WHERE screen_id = $1 ORDER BY started_at ASC',
          [screenId]
        )
      : await this.q.query('SELECT * FROM proof_of_play ORDER BY started_at ASC');
    return res.rows.map((r) => this.mapProofOfPlay(r));
  }

  // ---- Audit ----
  async saveAudit(record: AuditRecord): Promise<void> {
    await this.q.query(
      `INSERT INTO audit_log (id, user_id, action, target_type, target_id, details, ts)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         action = EXCLUDED.action,
         target_type = EXCLUDED.target_type,
         target_id = EXCLUDED.target_id,
         details = EXCLUDED.details,
         ts = EXCLUDED.ts`,
      [
        record.id,
        record.user_id,
        record.action,
        record.target_type,
        record.target_id,
        JSON.stringify(record.details ?? {}),
        record.ts
      ]
    );
  }

  async listAudit(): Promise<AuditRecord[]> {
    const res = await this.q.query('SELECT * FROM audit_log ORDER BY ts ASC');
    return res.rows.map((r) => this.mapAudit(r));
  }

  // ---- Signing Keys ----
  async getSigningKey(kid: string): Promise<SigningKeyRecord | undefined> {
    const res = await this.q.query('SELECT * FROM signing_keys WHERE kid = $1', [kid]);
    return res.rows[0] ? this.mapSigningKey(res.rows[0]) : undefined;
  }

  async saveSigningKey(key: SigningKeyRecord): Promise<void> {
    await this.q.query(
      `INSERT INTO signing_keys (kid, enc_private, public_pem, jwk, status, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (kid) DO UPDATE SET
         enc_private = EXCLUDED.enc_private,
         public_pem = EXCLUDED.public_pem,
         jwk = EXCLUDED.jwk,
         status = EXCLUDED.status,
         created_at = EXCLUDED.created_at`,
      [
        key.kid,
        key.enc_private ?? null,
        key.public_pem,
        JSON.stringify(key.jwk),
        key.status,
        key.created_at
      ]
    );
  }

  async listSigningKeys(): Promise<SigningKeyRecord[]> {
    const res = await this.q.query('SELECT * FROM signing_keys');
    return res.rows.map((r) => this.mapSigningKey(r));
  }

  // ---- Pending Commands ----
  async savePendingCommand(cmd: PendingCommand): Promise<void> {
    await this.q.query(
      `INSERT INTO pending_commands (id, screen_id, device_id, payload, created_at, delivered_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET
         screen_id = EXCLUDED.screen_id,
         device_id = EXCLUDED.device_id,
         payload = EXCLUDED.payload,
         created_at = EXCLUDED.created_at,
         delivered_at = EXCLUDED.delivered_at`,
      [
        cmd.id,
        cmd.screen_id,
        cmd.device_id,
        JSON.stringify(cmd.payload ?? {}),
        cmd.created_at,
        cmd.delivered_at ?? null
      ]
    );
  }

  async getPendingCommandsForDevice(deviceId: string): Promise<PendingCommand[]> {
    const res = await this.q.query(
      'SELECT * FROM pending_commands WHERE device_id = $1 AND delivered_at IS NULL ORDER BY created_at ASC',
      [deviceId]
    );
    return res.rows.map((r) => this.mapPendingCommand(r));
  }

  async listPendingCommands(): Promise<PendingCommand[]> {
    const res = await this.q.query(
      'SELECT * FROM pending_commands WHERE delivered_at IS NULL ORDER BY created_at ASC'
    );
    return res.rows.map((r) => this.mapPendingCommand(r));
  }

  async markCommandDelivered(id: string): Promise<void> {
    await this.q.query('UPDATE pending_commands SET delivered_at = $1 WHERE id = $2', [Date.now(), id]);
  }
}
