# Architecture — signage-server

Turunan SDD Server bagian 2–8. Kontrak dengan node: `PROTOCOL_CONTRACT.md`.

## 1. Gambaran
```
 Node (layar) ──HTTPS 443 (outbound dari node)──▶ Caddy (TLS, H2, aset) ─▶ app (api+realtime) ─▶ PostgreSQL
 Browser admin ───────────────────────────────────▶   │                     │
                                                       └─ /api/v1/player/assets/* (api cek token → X-Accel-Redirect setara)
                                    worker (FFmpeg, thumbnail, snapshot, konversi, backup, pembersihan) ◀─ pg-boss (PostgreSQL)
```
Jaringan Docker: `edge` (hanya proxy), `core` (proxy, app, worker, db), `egress-terbatas` (hanya worker snapshot; blokir alamat privat/link-local/metadata).

## 2. Layanan (profil ringan, compose.yaml)
| Layanan | Isi | Catatan |
|---|---|---|
| proxy | Caddy | TLS dari CA internal (IP sebagai SAN), routing, kompresi, rate limit dasar, kirim file aset |
| app | Node.js/TS: Fastify REST, WebSocket `/ws/player`, SSE `/events`, penyaji SPA `/cms/*` dan `/updates/*` | Satu proses; kode siap dipisah api/realtime |
| worker | Image sama, konkurensi 1 | FFmpeg, thumbnail, Playwright (snapshot) dan LibreOffice (dokumen) hanya per tugas, clamscan per unggahan |
| db | PostgreSQL 16 | Satu-satunya state: data, antrean (pg-boss), nonce dan sesi (tabel berumur pendek), LISTEN/NOTIFY |

Routing: `/cms/*`→app (SPA), `/api/v1/*`→app, `/ws/*` dan `/events`→app, `/api/v1/player/assets/*`→app lalu proxy kirim file, `/updates/*`→app, `/healthz` dan `/metrics` hanya jaringan internal.

## 3. Modul `apps/server/src`
| Modul | Tanggung jawab |
|---|---|
| `config` | `.env` tervalidasi (zod), `constants.ts` (nilai bersama kontrak) |
| `db` | Klien pg, migrasi, repositori |
| `auth` | Login Argon2id, TOTP, sesi, CSRF, RBAC (Admin/Kontributor/User, izin per grup layar) |
| `device-auth` | Verifikasi tanda tangan perangkat (ECDSA P-256 P1363), nonce, toleransi ±5 menit, token perangkat, pencabutan |
| `pairing` | register, long-poll, pair dengan kode/QR |
| `media` | Unggah tus, hash SHA-256, clamscan, deteksi tipe isi, thumbnail, job transcoding, kalkulasi kebutuhan rendisi |
| `playlist` | Item, entri bersarang, prioritas, RRULE, target; resolusi memakai `packages/engine` |
| `manifest` | Susun manifest per layar, kanonikalisasi RFC 8785, tanda tangan ES256, simpan di cache tabel, ETag, picu `manifest.changed` |
| `keys` | Kunci penandatangan (terenkripsi), rotasi via `keys`, kunci rilis pembaruan terpisah |
| `realtime` | WS (hello valid ≤5 s, ping 25 s), SSE, registry koneksi, perintah bertanda tangan, antrean perintah tertunda, deteksi offline 90 s, NOTIFY lintas proses |
| `player-api` | Endpoint node: manifest, assets, status, events, uploads |
| `commands` | Perintah ke layar + hasil (event/unggahan) |
| `emergency`, `approvals`, `freeze` | Siaran darurat, alur persetujuan, change freeze |
| `proofofplay`, `audit` | Pencatatan, ringkasan harian, retensi dan pembersihan, ekspor CSV |
| `updates` | Umpan `/updates/{platform}/latest` (format Tauri updater) |
| `ops` | `/healthz`, `/metrics`, cadangan terjadwal, pemantauan ruang disk dan jatah log (>90%) |
| `security` | Header, rate limit, proteksi WS (Origin untuk browser saja), anti-SSRF di worker |

## 4. Model data (usulan; sempurnakan lewat migrasi)
`users, roles, permission_groups, sessions, totp_secrets, audit_log` ·
`screens(id, name, group_key, orientation, timezone, critical, device_id, status, last_heartbeat_at, capabilities jsonb, pin_verifier jsonb, policy jsonb)` ·
`devices(id, public_key jwk, token_hash, revoked_at, platform, mode, version)` · `pairings(code, qr_token, poll_token_hash, expires_at, used)` ·
`groups, group_members` · `media(id, type, status, sha256, size, mime, meta)` · `renditions(media_id, kind(h264/hevc/original), codec, res, audio, path, sha256)` ·
`items, playlist_entries(item_id, child_id, priority, rrule, target)` · `screen_content(screen_id, root_item)` · `emergencies` · `changes(approval)` ·
`manifests(screen_id, version, body jsonb, sig)` · `signing_keys(kid, enc_private, public, status)` · `nonces(device_id, nonce, expires_at)` ·
`events(device_id, kind, detail, ts)` · `proof_of_play(screen_id, item_id, started_at, dur)` · `pop_daily(screen_id, item_id, day, plays)` · `jobs` (pg-boss).

## 5. Alur kunci
**Pairing**: node register → server buat pairing_code/qr_token/poll_token → node long-poll → Admin pair → server buat device_token + kembalikan kunci publik penandatangan.
**Publikasi konten**: Admin pilih konten → (persetujuan bila layar kritis) → `manifest` rebuild → simpan → NOTIFY → `realtime` kirim `manifest.changed` → node GET manifest (ETag) → unduh aset (Range) → aktivasi atomik.
**Pemilihan rendisi**: dari `capabilities` + resolusi layar: 2160p bila layar ≥3840 lebar; HEVC asli hanya bila `codecs` memuat `hevc` dan berkas kompatibel; selain itu H.264+AAC (transcode bila belum ada). URL di manifest sudah membawa rendisi terpilih.
**Perintah**: Admin POST `/screens/{id}/commands` → tanda tangan server → kirim lewat WS bila terhubung, bila tidak simpan dan kirim saat `hello` berikutnya (`cmd_pending` di ack heartbeat) → hasil lewat `event`/`POST /player/uploads`.
**Offline detection**: job tiap 15 s menandai layar offline bila `now - last_heartbeat > 90 s`.
**Retensi**: job harian meringkas proof-of-play (pop_daily), menghapus rinci > 180 hari, audit > 36 bulan; jika jatah log > 90% hapus rinci tertua dan beri peringatan.

## 6. Keamanan (ringkas)
TLS 1.3, HSTS, CSP, rate limit per IP/akun/perangkat; CSRF; nonce anti-replay di tabel; manifest dan perintah bertanda tangan; kunci terenkripsi saat istirahat dan dimuat saat start; HTML5 package dari origin terpisah dengan CSP ketat; web eksternal hanya domain di daftar putih; ClamAV per unggahan; audit semua tindakan.

## 7. Deployment
`deploy/compose.yaml`, `Caddyfile` (internal CA, IP sebagai SAN), `.env.example`, skrip: `install.sh` (Docker, UFW 443/80, unattended-upgrades), `backup.sh` (pg_dump + konfigurasi, rotasi), `restore.sh`, `show-ca-fingerprint.sh` (SHA-256 root CA untuk Setup node). Pembaruan: tarik image, `docker compose up -d`, migrasi otomatis, rollback ke tag sebelumnya.

## 8. Titik ekstensi (bukan tahap awal)
Redis/Valkey bila >1 replika app; pisah api/realtime; MediaMTX untuk RTSP; object storage S3; DNS + ACME DNS-01 bila ada domain.
