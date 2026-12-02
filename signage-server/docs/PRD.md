# PRD — Server Digital Signage

Turunan SDD v2.1.0. Versi: **1.0** (dokumen ini baru; sebelumnya hanya dirujuk). Status: ✅ ada · ◐ sebagian · ❌ belum (hasil audit 2026-12-01).

## 1. Tujuan
Server on-premise (satu organisasi, satu LAN, awalnya 10–15 layar, dapat tumbuh >20 dengan PostgreSQL) yang mengelola konten, penjadwalan, perangkat, dan menyiarkan manifest bertanda tangan ke node. **Fokus rilis ini:** ketahanan terhadap restart/mati listrik dan dukungan node yang autoplay dan bergabung ulang otomatis.

## 2. Pengguna
Admin, Kontributor, User/pengamat (RBAC per grup layar), Teknisi (pairing/provisioning).

## 3. Kebutuhan fungsional
| ID | Kebutuhan | Status | Tugas |
|---|---|---|---|
| AS-01 | Login Admin/Kontributor/User, sesi, RBAC, audit | ◐ (sesi di memori) | S1-3 |
| AS-02 | Manajemen layar, grup, playlist | ✅ | — |
| AS-03 | Unggah media, hash SHA-256, deteksi tipe, thumbnail | ◐ (buffer memori, tulis non-atomik) | S0-6 |
| AS-04 | Pairing node (kode/QR, long-poll) | ✅ | S1-5 (pengerasan) |
| AS-05 | Manifest bertanda tangan ES256, ETag, `manifest.changed` | ✅ | — |
| AS-06 | Distribusi aset dengan `Range`/`ETag` | ◐ (bug rentang) | S0-6 |
| AS-07 | WebSocket realtime `/ws/player`, heartbeat, deteksi offline 90 dtk | ◐ (bug soket) | S0-4 |
| AS-08 | Perintah ke layar (reload, restart, screenshot, dst.) + antrean offline | ◐ (antrean tak persisten) | S0-4, S1-3 |
| AS-09 | Bukti tayang, audit, retensi, ekspor CSV | ◐ (tak persisten) | S1-3 |
| AS-10 | Umpan pembaruan `/updates/{platform}/latest` | ◐ | S2-2 |
| AS-11 | Ops: `/healthz`, `/metrics`, backup, restore | ◐ (health statis) | S0-7, S1-6 |
| AS-12 | Darurat, persetujuan, change freeze | ❌/belum diaudit | — |
| **AS-20** | **Persistensi atomik**: `db.json` tmp+fsync+rename, `.bak`, debounce, screenshot ke berkas terpisah, flush saat SIGTERM | ❌ | S0-2 |
| **AS-21** | **Satu penulis state**; worker tidak menulis `db.json` | ❌ | S0-3 |
| **AS-22** | **PostgreSQL nyata** (`PgRepository`, migrasi, `/healthz` jujur, tahan PG belum siap) | ❌ | S1-1, S1-2, S1-4 |
| **AS-23** | **Koneksi WS tunggal per perangkat**, liveness `pong`, `hello` ber-validasi `ts`/nonce, `heartbeat_s` dari kebijakan | ❌ | S0-4, S0-5 |
| **AS-24** | **Kode galat autentikasi** `{error, code, server_time}` | ❌ | S0-5 |
| **AS-25** | **Endpoint `/healthz` tanpa auth** memuat `timestamp` untuk bootstrap jam node | ◐ | S0-7 |
| **AS-26** | **Persistensi** `events`, `proofOfPlay`, `sessions`, `pendingCommands` | ❌ | S1-3 |
| **AS-27** | **Pairing diperkeras**: kode 8 karakter, rate limit, hash token perangkat | ❌ | S1-5 |
| **AS-28** | **Konfigurasi produksi aman**, `/metrics` terautentikasi, sidik jari CA nyata, unit systemd, perbaikan deploy | ❌ | S1-6 |
| **AS-29** | **SSE `/events`** fallback (sesuai kontrak) atau penghapusan rute dari Caddy dan kontrak | ❌ | S1-7 |
| **AS-30** | **Jadwal di manifest** (`schedule` RRULE, `valid_from/to`), tanpa cadangan "semua media" implisit | ❌ | S2-1 |
| **AS-31** | **Jadwal daya layar** (`policy.power`, `cmd.power`) untuk CEC | ❌ | S2-3 |
| **AS-32** | **Provisioning**: token pendaftaran (`enrollment_token`), tampilan status baru di CMS (`identity_unknown`, `revoked`, `degraded`, disk, suhu), mDNS `_signage._tcp` | ❌ | S2-4, S2-5 |

## 4. Non-fungsional
- **Ketahanan**: server restart/mati listrik tidak menghilangkan perangkat terdaftar, playlist, atau media; tidak ada penulisan berkas kritis yang tidak atomik; pemulihan otomatis (systemd/compose `restart: unless-stopped`).
- **Kinerja**: 50 node tersambung bersamaan; heartbeat 30 dtk tidak menulis seluruh basis data per layar (debounce/transaksi); manifest di-cache dan di-ETag.
- **Keamanan**: aturan keras AGENTS.md; tanpa kredensial bawaan di produksi.
- **Observabilitas**: `/healthz` jujur (503 saat DB turun), `/metrics` terautentikasi; log JSON.
- **Anggaran**: penyimpanan 80 GB; retensi bukti tayang 180 hari, audit 36 bulan.
- **RAM idle** < ~1,5 GB dengan 15 layar.

## 5. Kriteria penerimaan
Dari SDD (perilaku normal) plus:
- **KS-1** Server `kill -9` saat menulis → boot dengan data valid dari `db.json`/`.bak` atau (mode Pg) transaksi utuh; perangkat tidak hilang (T-10, T-17, T-19).
- **KS-2** Node yang restart cepat menerima `manifest.changed`/perintah di soket barunya (T-22).
- **KS-3** Tiap penolakan autentikasi membawa `code` benar untuk tiap kasus (uji kontrak).
- **KS-4** 50 klien simulasi menyala serentak: semua `online` ≤ 3 menit, tanpa offline palsu (T-07).
- **KS-5** `Range` benar untuk `a-b`, `a-`, `-n`, `b` melebihi ukuran (kontrak §8).
- **KS-6** Produksi menolak start dengan rahasia bawaan.
- **KS-7** `/healthz` mengembalikan `timestamp` dan 503 saat DB tak tersedia.

## 6. Di luar lingkup
Multi-organisasi, SSO, SMTP, MDM, multi-zona/overlay, video wall tersinkron, RTSP.

## 7. Risiko
Migrasi JSON→PostgreSQL (data lama); perubahan kontrak harus kompatibel mundur (klien lama); pengaturan Caddy/CA untuk bare-metal; beban tulis heartbeat bila implementasi Pg tidak di-batch.

## 9. Kebutuhan keamanan (v1.1 PRD)
| ID | Kebutuhan | Status | Tugas |
|---|---|---|---|
| AS-33 | Default-tolak + RBAC pada semua rute CMS | ❌ (rute tanpa auth) | SK0-1 |
| AS-34 | Perlindungan jalur berkas/unggahan (traversal, tipe, ekstensi, pemindaian) | ❌ | SK0-2, SK0-3 |
| AS-35 | Tanpa pendaftaran mandiri; CSRF; CORS; proksi tepercaya; cookie `__Host-` | ❌ | SK0-4 |
| AS-36 | Rahasia/izin berkas aman; produksi menolak nilai bawaan | ❌ | SK0-5 |
| AS-37 | Autentikasi kuat: Argon2id, pembatasan, MFA, sesi persisten | ◐ | SK1-1 |
| AS-38 | Header keamanan, TLS 1.3, rate limit | ❌ | SK1-2 |
| AS-39 | Protokol v1.2: tanda tangan v2, nonce 10 menit, `serial`, perintah beraudiens | ❌ | SK1-3, SK1-4 |
| AS-40 | Token ter-hash, rotasi, pencabutan seketika, verifikasi sidik jari pairing | ❌ | SK1-5 |
| AS-41 | Audit tahan-ubah, event keamanan, peringatan | ❌ | SK1-6 |
| AS-42 | Kunci penandatangan terenkripsi + rotasi; umpan update bertanda tangan luring | ◐ | SK1-7, SK2-1 |
| AS-43 | Hardening host/kontainer/backup terenkripsi; CI keamanan | ❌ | SK1-8, SK1-9 |
**Kriteria penerimaan keamanan:** KS-8 SEC-T01..T11 lulus (K0) sebelum penyebaran; KS-9 SEC-T01..T29 lulus + `testssl`/ZAP/`nmap` bersih (K1); KS-10 tidak ada temuan High/Critical terbuka pada pentest internal (K2).
