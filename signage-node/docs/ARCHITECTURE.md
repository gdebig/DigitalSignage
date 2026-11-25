# Architecture — signage-node

Turunan SDD Node bagian 2–10. Kontrak dengan server: `PROTOCOL_CONTRACT.md`.

## 1. Prinsip
Satu **Player Core** (TypeScript) dibungkus **shell tipis** per platform. Semua logika tayang, sinkronisasi, dan keamanan ada di core; shell hanya menyediakan jendela, penyimpanan, kunci, penguncian OS, mulai otomatis, dan pembaruan. Core hanya bergantung pada adaptor berantarmuka tetap.

```
┌────────────── Shell (Tauri/Rust | Kotlin | Browser) ──────────────┐
│  Adapter: Net · KeyStore · Storage · Kiosk · Updater · DeviceInfo │
│  ┌──────────────────────── Player Core (TS) ───────────────────┐  │
│  │ Connection Mgr · Auth/Signer · Sync Engine · Asset Cache     │  │
│  │ Scheduler(engine) · Renderer · Command Handler · Telemetry   │  │
│  │ Lock Manager · Clock                                         │  │
│  └──────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────┘
        │ HTTPS 443 outbound (pin CA)
        ▼ Server
```

## 2. Adaptor (antarmuka tetap)
| Adaptor | Tugas | Desktop (Tauri) | Android | Browser |
|---|---|---|---|---|
| `Net` | HTTP/WS/SSE dengan pin CA, Range, backoff | Rust (`rustls` verifikator kustom, `tokio`); core memanggil lewat IPC/command; WebView tidak memanggil server | OkHttp + TrustManager/network security config (pin fingerprint) | `fetch`/WebSocket (tanpa pin; cadangan) |
| `KeyStore` | Kunci ECDSA P-256 tak dapat diekspor; tanda tangan; rahasia lokal | Rust: `keyring` (Credential Manager/libsecret) + `p256` | Android Keystore | WebCrypto `extractable:false` |
| `Storage` | Manifest, aset (berkas bernama SHA-256), antrean event, konfigurasi | Rust: `rusqlite` + berkas; WebView memuat aset lewat protokol kustom | SQLite + berkas privat | Cache Storage + IndexedDB |
| `Kiosk` | Fullscreen, kunci, auto-start, sesi | Windows: Assigned Access + auto-start; Linux: sesi kiosk tanpa desktop + systemd; macOS: Login Item/launchd | HOME launcher default + screen pinning + boot receiver + overlay + pengecualian baterai | `--kiosk --autoplay-policy=no-user-gesture-required` |
| `Updater` | Periksa/pasang pembaruan bertanda tangan + rollback | `tauri-plugin-updater` ← `/updates/{platform}/latest` | Sideload APK terkelola, verifikasi tanda tangan | Service Worker |
| `DeviceInfo` | CPU, memori, ruang, `capabilities`, audio out | Rust (`sysinfo`) + MediaCapabilities di WebView | Android API | Navigator |

## 3. Modul Player Core (`packages/player-core`)
| Modul | Tugas |
|---|---|
| Connection Manager | WS (`signage.v1`, `hello` bertanda tangan) → SSE → polling; reconnect 1/2/4…60 s jitter 20%; patuhi `Retry-After`; ping 25 s |
| Auth & Signer | Tandatangani permintaan (§3 kontrak), verifikasi tanda tangan manifest dan perintah, kelola kunci publik server (`keys`) |
| Sync Engine | Manifest bersyarat (ETag), verifikasi, diff aset, unduh paralel (2, Range), SHA-256, aktivasi atomik, GC aset setelah 24 jam |
| Asset Cache | Penyimpanan berkas bernama SHA-256, resume, ruang bebas (`policy.free_space_min`) |
| Scheduler | `packages/engine`: entri tayang pada waktu terkoreksi, zona waktu layar, prioritas, RRULE; berjalan tanpa server |
| Renderer | Tayang per tipe: gambar, `<video>` (audio menyala, loop, volume policy), animasi, web Live (iframe sandbox + allowlist; desktop dapat WebView penuh)/Snapshot, YouTube IFrame API, HLS (hls.js), widget, dokumen sebagai gambar; satu decoder video aktif; satu sumber audio aktif |
| Command Handler | Jalankan `cmd.*` hanya bila `sig` valid; hasil via event/unggah |
| Telemetry | Heartbeat 30 s ±10%, status, event, antrean offline 1000 entri (idempotent) |
| Lock Manager | Setup, overlay PIN (keyboard fisik), verifikasi PBKDF2 lokal, batas percobaan, laporan `pin_fail`/`fullscreen_exit` |
| Clock | Offset server dari `server_time` dan titik tengah RTT; dipakai jadwal dan `X-Ts` |

## 4. Mesin status node
`SETUP → REGISTERED(menunggu pairing) → PAIRED → SYNCING → PLAYING` ; dari PLAYING dapat `OFFLINE` (tetap tayang), `LOCKED` (overlay PIN), `FROZEN` (cmd.freeze: hanya konten cadangan), `EMERGENCY`. `cmd.reset` → `SETUP`. `bye{revoked}` → tahan tayangan terakhir lalu minta Setup ulang sesuai kebijakan.

## 5. Penyimpanan lokal
```
config/      # server_url, node_name, ca_fingerprint, proxy, ambang
manifests/   # aktif + sebelumnya
assets/      # <sha256>
db/          # SQLite: antrean event, status, verifier PIN
logs/        # berputar 50 MB
```
Kunci perangkat dan rahasia di keystore OS, bukan di berkas biasa.

## 6. Keamanan
Outbound-only; pin root CA; manifest/perintah bertanda tangan; kunci tak dapat diekspor; PIN verifier PBKDF2; kunci OS: Windows akun terbatas + Assigned Access; Linux sesi kiosk tanpa desktop + akun terbatas; Android pinning; port/USB dibatasi secara fisik; log tanpa rahasia. Konten aktif (HTML5) dari origin terpisah, iframe sandbox tanpa `allow-same-origin`.

## 7. Media dan WebView
Desktop memakai WebView bawaan OS → perilaku codec berbeda. Strategi: rendisi H.264+AAC sebagai dasar, HEVC bila MediaCapabilities `supported && smooth && powerEfficient`; pemilihan 2160p hanya bila layar ≥3840 lebar dan decoder lancar, selain itu 1080p lalu 720p; turunkan rendisi bila frame terlewat berulang. Kebutuhan sistem: Windows WebView2 Runtime (+ ekstensi HEVC bila perlu); Linux `libwebkit2gtk-4.1`, GStreamer (good, bad, libav, vaapi), ALSA/PipeWire; macOS bawaan. Cadangan bila uji gagal: pemutar native tertanam (libmpv/GStreamer) atau Electron.

## 8. Pembaruan dan provisioning
Updater: periksa `GET /updates/{platform}/latest`; pasang hanya bila tanda tangan kunci rilis (ditanam di aplikasi) dan hash valid; rollback otomatis bila gagal start. Provisioning manual: layar Setup, argumen CLI pemasang (`--server-url --ca-fingerprint --name-prefix`), atau berkas provisioning di sebelah pemasang.
