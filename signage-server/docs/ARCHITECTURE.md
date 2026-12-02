# Architecture — signage-server

Turunan SDD v2.1.0 bagian 3, 5, 9, 11, 12. Kontrak dengan node: `PROTOCOL_CONTRACT.md` v1.1.

## 1. Gambaran *(rancangan target; tidak berubah dari v1.0, lihat §9 untuk status as-built)*
```
 Node (layar) ──HTTPS 443 (outbound dari node)──▶ Caddy (TLS, H2) ─▶ app (api+realtime) ─▶ Repository ─▶ PostgreSQL | db.json
 Browser admin ───────────────────────────────────▶   │                     │
                                                       └─ /api/v1/player/assets/*  (Range, ETag)
                                    worker (FFmpeg, thumbnail, snapshot, backup, pembersihan) ◀─ antrean (pg-boss / tugas lokal)
```
Jaringan Docker: `edge` (proxy), `core` (internal), `egress-terbatas` (worker snapshot). Bare-metal: `signage-server.service` (systemd) di `127.0.0.1:3000` di belakang Caddy.

## 2. Layanan
| Layanan | Isi | Catatan |
|---|---|---|
| proxy | Caddy, CA internal | Rute `/api/*`, `/updates/*`, `/healthz`, `/ws/*`, (`/events` bila S1-7), SPA CMS |
| app | Fastify REST + WS (`ws`) + SSE | Satu proses; **satu-satunya penulis state** (AGENTS #12) |
| worker | Tugas latar (FFmpeg, backup, retensi) | Tidak menulis `db.json` sendiri |
| db | PostgreSQL 16 (standar produksi) | Tabel nonce/sesi/antrean perintah/event di PG |

## 3. Modul `apps/server/src` (perubahan v2.1 ★)
| Modul | Tanggung jawab |
|---|---|
| `config` ★ | `.env` zod; penolakan start produksi bila rahasia bawaan; `constants` dari kontrak |
| `db` ★ | `repository.ts` (antarmuka), `json-repository.ts` (atomik, debounce, `.bak`, flush), `pg-repository.ts`, `migrations/` |
| `auth` | Login, TOTP, sesi (persisten), CSRF, RBAC |
| `device-auth` ★ | Verifikasi tanda tangan perangkat, nonce, toleransi ±5 menit; **badan galat `{error, code, server_time}`** |
| `pairing` ★ | register/poll/pair; kode 8 karakter, rate limit, token disimpan sebagai hash |
| `media` ★ | Unggahan streaming ke `.part` → hash → `rename`; `Range` benar (a-b, a-, -n) |
| `playlist`, `manifest` ★ | Resolusi playlist; manifest bertanda tangan; **jadwal/validitas** (S2-1); tanpa cadangan "semua media" kecuali dikonfigurasi |
| `keys` | Kunci penandatangan `0600`; rotasi lewat `keys` |
| `realtime` ★ | WS: satu koneksi per perangkat, liveness `pong`, `hello` tervalidasi, perintah antre persisten; pemeriksa offline tunggal (15 dtk) |
| `player-api` | manifest, assets, status, events, uploads; screenshot ke `screenshots/<id>.jpg` |
| `commands`, `proofofplay`, `audit`, `updates`, `ops` ★ | `ops`: `/healthz` jujur (DB, `timestamp`), `/metrics` terautentikasi |
| `security` | Header, rate limit, anti-SSRF worker |

## 4. Perilaku kunci (normatif)
### 4.1 Persistensi `JsonRepository`
`persist()` hanya menandai kotor dan menjadwalkan `flush()` (debounce 500 ms; heartbeat tidak memaksa tulis segera). `flush()`: serialisasi snapshot tanpa field besar → `db.json.<pid>.tmp` → `fsync` → salin `db.json` ke `db.json.bak` → `rename` → `fsync` direktori. Muat: `db.json` → `db.json.bak` → **hentikan dengan galat jelas**. `SIGTERM/SIGINT`: `flush()` sebelum `app.close()`. Screenshot: berkas terpisah (tmp+rename).

### 4.2 WebSocket
`hello`: validasi `device`, `revoked`, tanda tangan, `|now−ts| ≤ toleransi`, nonce; bila ada klien lama → tutup (kode 4000 `replaced`); simpan klien baru; `welcome{server_time, heartbeat_s(policy), manifest_version}`; kirim perintah tertunda. `close`: hapus entri hanya jika `clients.get(id)?.ws === ws`. `ping` 25 dtk; tutup bila `pong` tak datang dalam 2 interval.

### 4.3 Autentikasi perangkat
Urutan: header → skew (`clock_skew`) → perangkat (`device_not_found`) → cabut (`device_revoked`) → token (`invalid_token`) → nonce (409 `nonce_reused`) → tanda tangan (`bad_signature`). Semua balasan memuat `server_time`; `X-Server-Time` selalu ada. Rute `/player/manifest` untuk perangkat dikenal tanpa layar → 404 `device_not_paired`.

### 4.4 Manifest
Satu manifest per layar, ES256 atas RFC 8785, ETag = versi (hash isi). Memuat (S2-1) `schedule{rrule,start,end}` per item, `valid_from/valid_to`, `policy.power`. Playlist kosong → manifest dengan root kosong (node menampilkan `fallback.html`), bukan seluruh media.

### 4.5 Aset
`Range` per kontrak §8; unggah streaming; nama berkas `<sha256>.<ext>`; `fsync` + `rename`.

## 5. Model data
Seperti usulan v1.0 (lihat SDD §3 dan `schema.sql`), ditambah: `commands(pending, delivered_at)`, `events`, `proof_of_play`, `sessions`, `nonces` persisten di PG; `devices.token_hash`; `screens.last_screenshot_path` (bukan blob); `screens.policy.power`. Migrasi berurutan di `src/db/migrations`.

## 6. Alur kunci
Pairing → publikasi konten → perintah → deteksi offline → retensi: sama seperti v1.0, dengan perubahan §4.

## 7. Deployment
- **Compose**: `restart: unless-stopped`, healthcheck `/healthz` (503 saat DB turun), sandi DB dari `.env`, satu definisi volume `storage_media`.
- **Bare-metal**: `deploy/signage-server.service` (`Restart=always`, `EnvironmentFile=/etc/signage/server.env`, `ExecStart=node apps/server/dist/index.js`, `StateDirectory`), PostgreSQL native atau mode JSON kecil.
- **Skrip**: `install.sh` (+ `show-ca-fingerprint.sh` yang benar-benar ada), `backup.sh`, `restore.sh`.

## 8. Titik ekstensi
Redis bila >1 replika; pisah api/realtime; MediaMTX; S3.

## 9. Status implementasi (as-built, 2026-12-01)
| Area | Kondisi kode | Rujukan |
|---|---|---|
| Penyimpanan | `Database` = Map + `db.json`; `pg` tidak dipakai | S-01, S-02, S-03, S-06 |
| Realtime | Race hapus klien; tanpa pong; `hello` tanpa ts/nonce | S-04, S-07 |
| Autentikasi perangkat | 401 tanpa `code`; `X-Server-Time` ada | S-05 |
| Pairing | kode 6 hex; token plaintext | S-08 |
| Media | Range bug; unggah buffer | S-09 |
| Manifest | tanpa jadwal; fallback semua media | S-10 |
| Ops/Deploy | health statis; default tidak aman; compose/Caddy cacat kecil; tanpa systemd | S-11, S-12 |
