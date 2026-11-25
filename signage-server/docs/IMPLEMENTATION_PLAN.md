# Implementation Plan & Task List — signage-server

Kerjakan berurutan. Tiap tugas = satu PR kecil dengan uji. Tandai `[x]` saat selesai (uji lulus). Rujukan SDD dalam kurung.
Prasyarat lintas-repo: `packages/protocol` dan `PROTOCOL_CONTRACT.md` dibuat pada M0 dan dipakai node.

## M0 — Fondasi (1)
- [x] S0.1 Monorepo pnpm, TS strict, ESLint, Prettier, Vitest, CI lokal (`pnpm lint typecheck test`).
- [x] S0.2 `deploy/compose.yaml`: proxy (Caddy internal CA, IP SAN), app, worker, db; jaringan edge/core/egress-terbatas; healthcheck. (2, 4.3)
- [x] S0.3 `config` (.env zod) + `constants.ts` dari kontrak §2.
- [x] S0.4 `packages/protocol`: tipe + JSON Schema: amplop WS, pesan, capabilities, manifest, policy, pin_verifier, updates. Uji skema dengan contoh dari kontrak.
- [x] S0.5 DB: migrasi awal (tabel inti §4 ARCHITECTURE), pg-boss, LISTEN/NOTIFY helper.
- [x] S0.6 `/healthz`, `/metrics`, log JSON, header keamanan.

## M1 — Identitas dan akses (2)
- [x] S1.1 Login Argon2id, sesi cookie, CSRF, rate limit/lockout. (6.1, 6.3)
- [x] S1.2 TOTP (wajib Admin), pemulihan oleh Admin.
- [x] S1.3 RBAC 3 peran + izin per grup layar; middleware; audit log semua mutasi.
- [x] S1.4 CRUD pengguna/peran oleh Admin (buat akun, reset sandi), akun Admin awal lewat skrip.

## M2 — Node protocol inti (3, 5.2) ← prioritas kompatibilitas
- [x] S2.1 `device-auth`: verifikasi ECDSA P-256 (P1363) + nonce + ±5 menit; header respons `X-Server-Time`.
- [x] S2.2 `pairing`: register, long-poll, pair (kode/QR), pencabutan token. (3.5)
- [x] S2.3 `keys`: kunci penandatangan ES256 terenkripsi, kanonikalisasi RFC 8785, rotasi `keys`. (5.4)
- [x] S2.4 `manifest`: builder (item sederhana dulu), ETag/304, simpan, NOTIFY.
- [x] S2.5 `realtime`: WS `/ws/player` (`hello` ≤5 s, welcome, ping 25 s), heartbeat+ack, deteksi offline 90 s. (3.3, 3.4)
- [x] S2.6 SSE `/events` + POST status/events (Idempotency-Key) + polling manifest. (3.1)
- [x] S2.7 Layanan aset Range/ETag dengan cek token perangkat. (3.1)
- [x] S2.8 **Gerbang kompatibilitas**: `pnpm test:contract` lulus terhadap fixture kontrak dan node simulator (lihat TESTING.md §4).

## M3 — Media dan konten (SRV-05..08)
- [x] S3.1 Unggah tus, SHA-256, tipe isi, clamscan on-demand, thumbnail.
- [x] S3.2 Deteksi kompatibilitas codec; job transcode FFmpeg (konkurensi 1, nice) ke H.264+AAC bila perlu; HEVC apa adanya; jaga trek audio.
- [x] S3.3 Pemilihan rendisi dari `capabilities`; URL aset di manifest.
- [x] S3.4 Tipe lain: animasi, HTML5 sandbox (origin terpisah), web Live/Snapshot (Playwright, anti-SSRF), YouTube, HLS, widget, dokumen→gambar.

## M4 — Playlist dan jadwal (SRV-07)
- [x] S4.1 Item/playlist bersarang, prioritas, target. Gunakan `packages/engine` (RRULE) bersama node.
- [x] S4.2 Timeline preview `GET /media/{id}/timeline`.
- [x] S4.3 Konten terpilih per layar/grup, penyaringan target dan izin, manifest lengkap (policy: volume, heartbeat_s, download_parallel, domain_allowlist, free_space_min; `pin_verifier`).

## M5 — Operasi dan kontrol (SRV-12..14)
- [x] S5.1 Perintah bertanda tangan (semua `cmd.*`), antrean tertunda, hasil lewat event/unggahan `POST /player/uploads`, `cmd.migrate` dan `cmd.reset`.
- [x] S5.2 Siaran darurat; persetujuan; change freeze; reset PIN (verifier PBKDF2 baru masuk manifest).
- [x] S5.3 Umpan `/updates/{platform}/latest` (format Tauri) + kunci rilis terpisah.

## M6 — CMS web (SPA)
- [x] S6.1 Kerangka SPA, login, MFA, navigasi per peran.
- [x] S6.2 Layar dan grup, status, pairing (kode/QR), perintah, screenshot/log viewer.
- [x] S6.3 Media library + unggah, playlist editor, timeline, persetujuan, darurat.
- [x] S6.4 Pengguna/peran, audit, pengaturan retensi, peringatan layar offline, tampil fingerprint CA.

## M7 — Data, retensi, ketahanan (SRV-18..20)
- [x] S7.1 Proof-of-play, ringkasan harian, retensi harian, ekspor CSV, peringatan >90% jatah log.
- [x] S7.2 `backup.sh`/`restore.sh` (pg_dump + konfigurasi), rotasi, uji restore; prosedur salinan kunci+`.env` offline.
- [x] S7.3 Pemantauan disk/anggaran 80 GB, peringatan.

## M8 — Penerimaan
- [x] S8.1 Skrip instal teknisi (`install.sh`), `docs/INSTALL.md` dari SDD 7.5.
- [x] S8.2 Uji beban 15 koneksi WS, ketahanan (matikan server/jaringan), uji keamanan (replay, tanda tangan palsu, SSRF).
- [x] S8.3 Ukur RAM idle, latensi perintah, kapasitas 20×640 MB.
- [x] S8.4 Jalankan uji lintas-repo dengan node nyata (TESTING.md §4) dan isi laporan verifikasi.

## Definisi selesai (setiap tugas)
Kode + uji; lint/typecheck/test hijau; tidak ada rahasia di repo; dokumen/OpenAPI diperbarui; `PROTOCOL_CONTRACT.md` tidak diubah sepihak.
