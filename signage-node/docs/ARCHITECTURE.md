# Architecture — signage-node

Turunan SDD v2.1.0 bagian 4, 10, 11, 12. Kontrak dengan server: `PROTOCOL_CONTRACT.md` v1.1.

## 1. Prinsip
Satu **Player Core** (TypeScript) dibungkus **shell tipis**. Semua logika tayang, sinkronisasi, keamanan ada di core; shell menyediakan jendela, penyimpanan, kunci, jaringan, penguncian OS, mulai otomatis, watchdog. Core hanya bergantung pada adaptor berantarmuka tetap. **Shell prioritas: Linux Kiosk (`apps/host` + Chromium)**.

```
systemd ─▶ signage-node.service (apps/host, Node.js)  ◀── watchdog (sd_notify) / Restart=always
              │  127.0.0.1:5174 (loopback saja)
              │   /            : UI (apps/web dist)
              │   /__state/*   : identitas (identity.json), konfigurasi
              │   /__media/*   : aset (<sha256>, Range, .part, commit+verifikasi hash)
              │   /__sign      : tanda tangan ECDSA (kunci tinggal di host)
              │   /__sysinfo   : disk/CPU/mem/suhu     /__alive : denyut render
              │   (N1-10) /__net/* : gateway ke server (TLS pin CA)
              ▼
signage-kiosk.service/skrip ─▶ chromium --kiosk http://127.0.0.1:5174 (gelung relaunch)
              │
   ┌──────────┴────────── Player Core (TS, di halaman) ─────────────────┐
   │ Connection · Auth/Signer · Sync · Asset Cache · Scheduler · Renderer │
   │ Command · Telemetry · Lock · Clock                                   │
   └──────────────────────────────────────────────────────────────────────┘
        │ HTTPS 443 outbound (pin CA)
        ▼ Server
```

## 2. Adaptor (antarmuka tetap, `packages/player-core/src/adapters.ts`)
| Adaptor | Linux Kiosk (BARU) | Web dev (`adapters/web.ts`, dipertahankan) |
|---|---|---|
| `KeyStore` | `HostKeyStoreAdapter`: kunci dibuat/disimpan host (`0600`), `sign()` → `POST /__sign`; kunci publik via `GET /__state/pubkey` | WebCrypto/@noble di `localStorage` (**hanya dev**, tampilkan peringatan) |
| `Storage` | `HostStorageAdapter`: `getItem/setItem` ke `/__state/kv` (JSON atomik); `saveAsset` per potongan ke `/__media/<sha>.part`, `commit`; `getAssetUri` = `http://127.0.0.1:5174/__media/<sha>` | `localStorage` + IndexedDB |
| `DeviceInfo` | `HostDeviceInfoAdapter`: nilai nyata dari `/__sysinfo` | stub |
| `Net` | N1-10: `/__net/*` gateway dengan pin CA; sebelum itu `fetch` langsung (penyimpangan tercatat) | `fetch`/WebSocket |
| `Kiosk` | Dikelola systemd + skrip kiosk, bukan oleh halaman | — |
| `Updater` | F2: paket/tarball bertanda tangan + rollback pasca-update | — |
| `DisplayPower` | F2: `cec-ctl`/`cec-client` | — |
Semua adaptor memenuhi antarmuka yang sama sehingga `player-core` tidak berubah.

## 3. Modul Player Core (perubahan v2.1 ditandai ★)
| Modul | Tugas |
|---|---|
| Connection Manager ★ | WS `signage.v1`; backoff 1→60 dtk jitter 20% + jitter awal 0–15 dtk; fallback SSE/polling; mendengarkan `bye`; menutup dan membuat ulang soket tanpa menghapus identitas |
| Auth & Signer ★ | Tanda tangan permintaan (via adaptor `KeyStore`); `classifyAuthFailure()` (§6); **verifikasi nyata** manifest/perintah; pin kunci server dari pairing |
| Sync Engine ★ | ETag; diff aset; unduh `Range` per potongan, resume; verifikasi SHA-256 (di host); aktivasi atomik; GC setelah aktivasi + 24 jam; satu item gagal tidak menggagalkan manifest |
| Asset Cache ★ | Lewat `StorageAdapter` (sistem berkas), bukan IndexedDB |
| Scheduler | Jam terkoreksi; RRULE; berjalan tanpa server |
| Renderer ★ | Per tipe; **lewati item rusak ≤ 2 dtk**; `fallback.html`; kirim `/__alive` tiap 10 dtk |
| Command Handler | `cmd.*` hanya bila `sig` valid (verifikasi nyata); `cmd.power` (F2) |
| Telemetry ★ | Heartbeat 30 dtk ±10%; antrean event JSONL di host (maks 1000); `error_count` nyata; screenshot nyata (host, CDP/`grim`/`import`) |
| Lock Manager | Setup/PIN |
| Clock ★ | Offset dari `/healthz` + `welcome`/ack; `clock_anchor` dipersist; `max(jam sistem + offset, anchor)` |

## 4. Mesin status node
`SETUP → REGISTERED → PAIRED → SYNCING → PLAYING`; dari PLAYING: `OFFLINE` (tetap tayang), `LOCKED`, `FROZEN`, `EMERGENCY`. Tambahan v2.1: `IDENTITY_UNKNOWN` (D-1: tetap memutar cache + lencana), `REVOKED` (D-2: layar netral berlogo), `DEGRADED` (memakai `fallback.html`). `cmd.reset` → `SETUP`.

## 5. Penyimpanan lokal (`StateDirectory`, default `/var/lib/signage`, partisi `SIGNAGE_DATA` pada profil A)
```
identity.json(+.bak)   # device_id, token, JWK publik, kunci publik server (pin); 0600; privat di keys/
keys/device.key        # 0600
state/kv.json(+.bak)   # player_config, active_manifest ref, clock_anchor
manifests/             # aktif + sebelumnya
media/<sha256>         # aset terverifikasi;  media/.parts/<sha256>.part (+ .offset)
events/queue.jsonl     # antrean event offline (maks 1000)
logs/                  # berputar 50 MB
run/running.lock       # penanda boot bersih
```
Semua penulisan: `.tmp` → `fsync` → `rename`; muat: berkas utama → `.bak` → (jika keduanya rusak) mulai dari Setup, bukan error diam.

## 6. Menafsirkan kegagalan autentikasi
```ts
type AuthVerdict = 'retry_now' | 'transient' | 'revoked' | 'unknown_device';
// body.code (kontrak §3): clock_skew→retry_now(1x); device_revoked→revoked;
// device_not_found / 404 device_not_paired→unknown_device; lainnya/tanpa code→transient
```
Perilaku: kontrak §10. **Dilarang** memanggil `removeItem('player_config')`/`clearKeys()` dari jalur ini.

## 7. Matriks ketahanan galat (normatif)
| Galat | Respons | Pemulihan |
|---|---|---|
| Jaringan/server mati | Cache tetap tayang; backoff | Otomatis |
| `clock_skew` | Koreksi jam, ulang 1× | Otomatis |
| `device_not_found` (D-1) | Cache + lencana; coba tiap 60 dtk (24 jam); kunci aman | Pair ulang manual |
| `device_revoked` (D-2) | Hentikan; layar netral; identitas disimpan | Pair ulang manual |
| Tanda tangan manifest salah | Tolak; manifest aktif tetap; `manifest_reject` | Menunggu manifest sah |
| Unduhan putus/daya mati | Lanjut dari `.part` | Otomatis |
| SHA-256 tidak cocok | Hapus `.part`, ulang ≤3×, lewati item + `asset_fail` | Otomatis |
| Aset hilang/rusak di disk | Lewati item, tandai unduh ulang | Otomatis |
| Media gagal diputar | Lewati ≤2 dtk, `error_count++`, `render_error` | Otomatis |
| Playlist kosong/semua gagal | `fallback.html` | Saat manifest sah |
| Halaman beku (tanpa `/__alive` >60 dtk) / peramban mati | Restart peramban; 3× gagal → restart unit; 5× → reboot terkendali | Otomatis |
| Host crash | systemd restart <5 dtk; peramban memuat ulang | Otomatis |
| Disk <10% | GC; tolak unduhan baru; `disk_low` | Otomatis/operator |
| `identity.json` rusak | `.bak`; jika tak ada → Setup | Pair ulang |
| Jam mundur | pakai `clock_anchor` | Otomatis |
| Update gagal start 3× | Rollback; `update_rollback` | Otomatis |

## 8. Urutan boot target
| T+ | Kejadian |
|---|---|
| 0 s | Firmware/OS; `SIGNAGE_DATA` terpasang; NTP/`fake-hwclock` |
| 10–20 s | Autologin, sesi grafis |
| 15–25 s | `signage-node.service` aktif; host memuat `identity.json`, menyajikan UI (tanpa menunggu jaringan; **tanpa `network-online.target`**) |
| 20–30 s | Skrip kiosk menunggu `GET /__health` lokal lalu meluncurkan Chromium |
| 25–40 s | Halaman memuat identitas → `startPlayer` → `active_manifest` → **konten cache tayang** |
| +0–15 s acak | `/healthz` (jam) → WS `hello` |
| setelah `welcome` | bandingkan versi manifest → unduh → aktivasi atomik |

## 9. Keamanan
Outbound-only ke jaringan; listener hanya loopback (DEC-005); kunci di host `0600`, bukan di JS halaman (DEC-007); tanda tangan manifest/perintah diverifikasi; pin CA (N1-10); akun sistem `signage` tanpa shell login; unit systemd dengan `NoNewPrivileges`, `ProtectSystem=strict`, `ReadWritePaths=<StateDirectory>`; Chromium dengan profil khusus di `StateDirectory`, tanpa ekstensi, `--incognito` tidak dipakai (butuh profil persisten untuk kebijakan autoplay); konten HTML5 dalam iframe sandbox tanpa `allow-same-origin`.

## 10. Provisioning & pembaruan
Provisioning: `install-autostart.sh --server-url https://IP --ca-fingerprint <sha256> [--data-partition /dev/…]` atau berkas `signage-node.json` di partisi boot. Pembaruan (F2): paket bertanda tangan kunci rilis terpisah, pemasangan atomik (symlink `current`→`releases/<ver>`), rollback otomatis bila 3× gagal start. Overlay root read-only: urutan di SDD §10.12 (aktifkan **terakhir**, setelah uji boot).
