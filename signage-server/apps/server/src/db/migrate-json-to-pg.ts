import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config/index.js';
import { JsonRepository } from './json-repository.js';
import { PgRepository } from './pg-repository.js';

export interface MigrationSummary {
  users: number;
  sessions: number;
  groups: number;
  playlists: number;
  screens: number;
  devices: number;
  pairings: number;
  media: number;
  signingKeys: number;
  auditLogs: number;
  events: number;
  proofOfPlay: number;
  pendingCommands: number;
}

/**
 * S1-2: Memigrasikan seluruh data dari `db.json` (melalui `JsonRepository`) ke `PgRepository`
 * dalam satu transaksi atomik secara idempoten (aman dijalankan berulang kali).
 */
export async function migrateJsonToPg(
  source: JsonRepository | string,
  target: PgRepository
): Promise<MigrationSummary> {
  const ownsSource = typeof source === 'string';
  const jsonRepo = typeof source === 'string' ? new JsonRepository(source) : source;

  try {
    await target.init();

    const users = jsonRepo.listUsers();
    const sessions = jsonRepo.listSessions();
    const groups = jsonRepo.listGroups();
    const playlists = jsonRepo.listPlaylists();
    const screens = jsonRepo.listScreens();
    const devices = jsonRepo.listDevices();
    const pairings = jsonRepo.listPairings();
    const media = jsonRepo.listMedia();
    const signingKeys = jsonRepo.listSigningKeys();
    const auditLogs = jsonRepo.listAudit();
    const events = jsonRepo.listEvents();
    const proofOfPlay = jsonRepo.listProofOfPlay();
    const pendingCommands = jsonRepo.listPendingCommands();

    await target.withTransaction(async (tx) => {
      for (const u of users) await tx.saveUser(u);
      for (const s of sessions) await tx.createSession(s);
      for (const g of groups) await tx.saveGroup(g);
      for (const p of playlists) await tx.savePlaylist(p);
      for (const m of media) await tx.saveMedia(m);
      for (const d of devices) await tx.saveDevice(d);
      for (const s of screens) await tx.saveScreen(s);
      for (const pr of pairings) await tx.savePairing(pr);
      for (const k of signingKeys) await tx.saveSigningKey(k);
      for (const a of auditLogs) await tx.saveAudit(a);
      for (const ev of events) await tx.saveEvent(ev);
      for (const pop of proofOfPlay) await tx.saveProofOfPlay(pop);
      for (const cmd of pendingCommands) await tx.savePendingCommand(cmd);
    });

    return {
      users: users.length,
      sessions: sessions.length,
      groups: groups.length,
      playlists: playlists.length,
      screens: screens.length,
      devices: devices.length,
      pairings: pairings.length,
      media: media.length,
      signingKeys: signingKeys.length,
      auditLogs: auditLogs.length,
      events: events.length,
      proofOfPlay: proofOfPlay.length,
      pendingCommands: pendingCommands.length
    };
  } finally {
    if (ownsSource) {
      jsonRepo.close();
    }
  }
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1] ? resolve(process.argv[1]) : '';
if (entryArg === currentFile) {
  (async () => {
    const config = loadConfig();
    if (!config.DATABASE_URL) {
      console.error('[migrate:json-to-pg] DATABASE_URL wajib diatur di lingkungan/.env.');
      process.exit(1);
    }
    const pgRepo = new PgRepository({
      connectionString: config.DATABASE_URL,
      storageDir: config.STORAGE_DIR,
      autoSeedDefaults: false
    });
    try {
      const summary = await migrateJsonToPg(config.STORAGE_DIR, pgRepo);
      console.log('[migrate:json-to-pg] Migrasi selesai secara idempoten:', JSON.stringify(summary));
    } finally {
      await pgRepo.close();
    }
  })().catch((err) => {
    console.error('[migrate:json-to-pg] Gagal:', err);
    process.exit(1);
  });
}
