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

export type MaybePromise<T> = T | Promise<T>;

export function isPromiseLike<T>(value: MaybePromise<T>): value is Promise<T> {
  return value !== null && typeof value === 'object' && typeof (value as Promise<T>).then === 'function';
}

/**
 * Helper untuk menjaga eksekusi tetap sinkron saat `Repository` sinkron (`JsonRepository`),
 * sambil tetap mendukung penuh `Promise` saat `Repository` asinkron (`PgRepository`).
 */
export function thenMaybe<T, R>(value: MaybePromise<T>, fn: (v: T) => MaybePromise<R>): MaybePromise<R> {
  if (isPromiseLike(value)) {
    return value.then(fn);
  }
  return fn(value);
}

export interface RepositoryOptions {
  debounceMs?: number;
}

/**
 * S1-1 / S1-2: Antarmuka repositori independen-penyimpanan untuk seluruh service & `app.ts`.
 * Diimplementasikan secara sinkron oleh `JsonRepository` dan secara asinkron ACID oleh `PgRepository`.
 */
export interface Repository {
  // Lifecycle, migrations & transactions
  init?(): Promise<void>;
  withTransaction<T>(fn: (tx: Repository) => MaybePromise<T>): MaybePromise<T>;
  isHealthy(): MaybePromise<boolean>;
  flush(): MaybePromise<boolean>;
  getFlushCount(): number;
  close(): MaybePromise<void>;

  // Screenshots
  saveScreenScreenshot(
    screenId: string,
    base64OrDataUrl: string,
    capturedAt?: number
  ): MaybePromise<Screen | null>;
  readScreenScreenshotDataUrl(screenId: string): MaybePromise<string | null>;

  // Users
  getUserByUsername(username: string): MaybePromise<User | undefined>;
  getUserById(id: string): MaybePromise<User | undefined>;
  saveUser(user: User): MaybePromise<void>;
  listUsers(): MaybePromise<User[]>;
  deleteUser(id: string): MaybePromise<void>;

  // Sessions
  createSession(session: Session): MaybePromise<void>;
  getSession(id: string): MaybePromise<Session | undefined>;
  listSessions(): MaybePromise<Session[]>;
  deleteSession(id: string): MaybePromise<void>;
  cleanExpiredSessions(): MaybePromise<void>;

  // Screens
  getScreenById(id: string): MaybePromise<Screen | undefined>;
  getScreenByDeviceId(deviceId: string): MaybePromise<Screen | undefined>;
  listScreens(): MaybePromise<Screen[]>;
  saveScreen(screen: Screen): MaybePromise<void>;
  deleteScreen(id: string): MaybePromise<void>;

  // Groups
  getGroupById(id: string): MaybePromise<ScreenGroup | undefined>;
  listGroups(): MaybePromise<ScreenGroup[]>;
  saveGroup(group: ScreenGroup): MaybePromise<void>;
  deleteGroup(id: string): MaybePromise<void>;

  // Playlists
  getPlaylistById(id: string): MaybePromise<Playlist | undefined>;
  listPlaylists(): MaybePromise<Playlist[]>;
  savePlaylist(playlist: Playlist): MaybePromise<void>;
  deletePlaylist(id: string): MaybePromise<void>;

  // Devices
  getDeviceById(id: string): MaybePromise<Device | undefined>;
  listDevices(): MaybePromise<Device[]>;
  saveDevice(device: Device): MaybePromise<void>;

  // Pairings
  savePairing(pairing: Pairing): MaybePromise<void>;
  getPairingByCode(code: string): MaybePromise<Pairing | undefined>;
  getPairingByQrToken(qrToken: string): MaybePromise<Pairing | undefined>;
  getPairingByPollToken(pollToken: string): MaybePromise<Pairing | undefined>;
  getPairingByDeviceId(deviceId: string): MaybePromise<Pairing | undefined>;
  listPairings(): MaybePromise<Pairing[]>;

  // Nonces (anti-replay)
  hasNonce(deviceId: string, nonce: string): MaybePromise<boolean>;
  saveNonce(deviceId: string, nonce: string, expiresAt: number): MaybePromise<void>;
  cleanExpiredNonces(): MaybePromise<void>;

  // Media
  getMediaById(id: string): MaybePromise<MediaItem | undefined>;
  listMedia(): MaybePromise<MediaItem[]>;
  saveMedia(item: MediaItem): MaybePromise<void>;
  deleteMedia(id: string): MaybePromise<void>;

  // Events
  saveEvent(event: EventRecord): MaybePromise<void>;
  listEvents(deviceId?: string): MaybePromise<EventRecord[]>;

  // Proof of Play
  saveProofOfPlay(record: ProofOfPlayRecord): MaybePromise<void>;
  listProofOfPlay(screenId?: string): MaybePromise<ProofOfPlayRecord[]>;

  // Audit
  saveAudit(record: AuditRecord): MaybePromise<void>;
  listAudit(): MaybePromise<AuditRecord[]>;

  // Signing Keys
  getSigningKey(kid: string): MaybePromise<SigningKeyRecord | undefined>;
  saveSigningKey(key: SigningKeyRecord): MaybePromise<void>;
  listSigningKeys(): MaybePromise<SigningKeyRecord[]>;

  // Pending Commands
  savePendingCommand(cmd: PendingCommand): MaybePromise<void>;
  getPendingCommandsForDevice(deviceId: string): MaybePromise<PendingCommand[]>;
  listPendingCommands(): MaybePromise<PendingCommand[]>;
  markCommandDelivered(id: string): MaybePromise<void>;
}
