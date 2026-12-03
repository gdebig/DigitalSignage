import { Database } from '../../apps/server/dist/db/database.js';

const storageDir = process.env.STORAGE_DIR;
const mode = process.env.VICTIM_MODE || 'flush-loop';

if (!storageDir) {
  console.error('STORAGE_DIR is required');
  process.exit(2);
}

const db = new Database(storageDir, { debounceMs: 5 });

if (mode === 'seed-and-flush-loop') {
  // Ensure initial committed paired device & screen exist on disk (both db.json & .bak)
  db.saveDevice({
    id: 'dev-kill9-committed',
    public_key: { kty: 'EC', crv: 'P-256', x: 'abc', y: 'def' },
    token_hash: 'deadbeef0001',
    platform: 'linux',
    mode: 'browser',
    version: '1.0.0',
    capabilities: {
      codecs: ['h264'],
      max_resolution: [1920, 1080],
      audio_out: 'hdmi',
      hls: true,
      webrtc: false,
      service_worker: false,
      wake_lock: false,
      mediacaps: {}
    },
    created_at: Date.now()
  });
  db.saveScreen({
    id: 'screen-kill9-committed',
    name: 'Committed Kill-9 Screen',
    group_id: null,
    group_key: 'general',
    device_id: 'dev-kill9-committed',
    playlist_id: null,
    orientation: 'landscape',
    timezone: 'Asia/Jakarta',
    critical: true,
    status: 'playing',
    last_heartbeat_at: Date.now(),
    created_at: Date.now()
  });
  db.flush();

  // Second write creates db.json.bak with committed data too
  const s = db.getScreenById('screen-kill9-committed');
  if (s) {
    s.last_heartbeat_at = Date.now() + 1;
    db.saveScreen(s);
    db.flush();
  }

  // Signal parent that committed baseline is flushed and continuous flush storm is starting
  process.stdout.write('READY\n');

  let seq = 0;
  const interval = setInterval(() => {
    seq += 1;
    const screen = db.getScreenById('screen-kill9-committed');
    if (screen) {
      screen.last_heartbeat_at = Date.now() + seq;
      db.saveScreen(screen);
      db.flush();
    }
    if (seq === 5) {
      process.stdout.write('FLUSHING\n');
    }
  }, 5);

  process.on('SIGTERM', () => {
    clearInterval(interval);
    db.close();
    process.exit(0);
  });
}
