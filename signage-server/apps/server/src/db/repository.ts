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

export interface RepositoryOptions {
  debounceMs?: number;
}

/**
 * S1-1: Antarmuka repositori independen-penyimpanan untuk seluruh service & `app.ts`.
 * Diimplementasikan oleh `JsonRepository` (S0-2 / S1-1) dan `PgRepository` (S1-2).
 */
export interface Repository {
  // Lifecycle & health
  isHealthy(): boolean;
  flush(): boolean;
  getFlushCount(): number;
  close(): void;

  // Screenshots
  saveScreenScreenshot(screenId: string, base64OrDataUrl: string, capturedAt?: number): Screen | null;
  readScreenScreenshotDataUrl(screenId: string): string | null;

  // Users
  getUserByUsername(username: string): User | undefined;
  getUserById(id: string): User | undefined;
  saveUser(user: User): void;
  listUsers(): User[];
  deleteUser(id: string): void;

  // Sessions
  createSession(session: Session): void;
  getSession(id: string): Session | undefined;
  deleteSession(id: string): void;

  // Screens
  getScreenById(id: string): Screen | undefined;
  getScreenByDeviceId(deviceId: string): Screen | undefined;
  listScreens(): Screen[];
  saveScreen(screen: Screen): void;
  deleteScreen(id: string): void;

  // Groups
  getGroupById(id: string): ScreenGroup | undefined;
  listGroups(): ScreenGroup[];
  saveGroup(group: ScreenGroup): void;
  deleteGroup(id: string): void;

  // Playlists
  getPlaylistById(id: string): Playlist | undefined;
  listPlaylists(): Playlist[];
  savePlaylist(playlist: Playlist): void;
  deletePlaylist(id: string): void;

  // Devices
  getDeviceById(id: string): Device | undefined;
  listDevices(): Device[];
  saveDevice(device: Device): void;

  // Pairings
  savePairing(pairing: Pairing): void;
  getPairingByCode(code: string): Pairing | undefined;
  getPairingByQrToken(qrToken: string): Pairing | undefined;
  getPairingByPollToken(pollToken: string): Pairing | undefined;
  getPairingByDeviceId(deviceId: string): Pairing | undefined;
  listPairings(): Pairing[];

  // Nonces (anti-replay)
  hasNonce(deviceId: string, nonce: string): boolean;
  saveNonce(deviceId: string, nonce: string, expiresAt: number): void;
  cleanExpiredNonces(): void;

  // Media
  getMediaById(id: string): MediaItem | undefined;
  listMedia(): MediaItem[];
  saveMedia(item: MediaItem): void;
  deleteMedia(id: string): void;

  // Events
  saveEvent(event: EventRecord): void;
  listEvents(deviceId?: string): EventRecord[];

  // Proof of Play
  saveProofOfPlay(record: ProofOfPlayRecord): void;
  listProofOfPlay(screenId?: string): ProofOfPlayRecord[];

  // Audit
  saveAudit(record: AuditRecord): void;
  listAudit(): AuditRecord[];

  // Signing Keys
  getSigningKey(kid: string): SigningKeyRecord | undefined;
  saveSigningKey(key: SigningKeyRecord): void;
  listSigningKeys(): SigningKeyRecord[];

  // Pending Commands
  savePendingCommand(cmd: PendingCommand): void;
  getPendingCommandsForDevice(deviceId: string): PendingCommand[];
  markCommandDelivered(id: string): void;
}
