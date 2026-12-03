# IMPLEMENTATION_PLAN — signage-server

Kerjakan **berurutan**; **Fase K0 (keamanan kritis) lebih dulu**. Satu tugas = satu PR/commit. Tandai `[x]` bila "Selesai bila" terpenuhi dan `pnpm lint && pnpm typecheck && pnpm test && pnpm test:contract` hijau. Rujukan temuan (S-xx) di SDD v2.1.0 §11. Semua perubahan kontrak bersifat aditif dan **kompatibel mundur** dengan node lama.

---

## Fase K — Keamanan (rincian: `SECURITY.md`, `SECURITY_PROTOCOL.md`)

> **Fase K0 dikerjakan PERTAMA**, sebelum S0-* dan sebelum server dijangkau pihak selain pengembang. Temuan SF-01..SF-03 memungkinkan siapa pun di LAN mengelola/menghapus konten, mengirim perintah ke layar, dan berpotensi membaca kunci penandatangan.

### K0 — Penutupan celah kritis
- [x] **SK0-1 Default-tolak + RBAC** (SF-01, SV-01/02): hook `onRequest` global; tabel `routeAccess` (`public|device|session:<peran>`); pemeriksaan peran + izin grup; uji build yang gagal bila ada rute tak terdaftar. Selesai bila: SEC-T01 (matriks rute × peran) hijau; tanpa sesi semua rute non-public → 401.
  - **Rencana singkat SK0-1 (2026-12-02):**
    1. Buat modul `apps/server/src/security/route-access.ts` berisi tabel `ROUTE_ACCESS` (`public | device | session:user | session:contributor | session:admin`), hook `onRoute` (mencatat seluruh rute terdaftar), validator `assertAllRoutesRegistered()` (gagal uji/build bila ada rute belum terdaftar), hook global `onRequest` (default-tolak `403` untuk rute tak terdaftar, `401` tanpa sesi pada rute `session:*`, `403` bila peran tidak mencukupi), serta helper otorisasi grup (`canAccessGroup`), perintah ringan vs berdampak (`isAdminOnlyCommand`), dan kepemilikan media (`canDeleteMedia`).
    2. Perluas `User` (`allowed_groups?: string[]`) dan `MediaItem` (`uploaded_by?: string | null`) pada `apps/server/src/db/types.ts` serta simpan `uploaded_by` pada `media/service.ts` dan `allowed_groups` pada CRUD pengguna (`/api/v1/users*`).
    3. Integrasikan hook global pada `apps/server/src/app.ts`, tegakkan penyaringan/otorisasi per grup pada rute layar/grup/perintah/proof-of-play, kepemilikan hapus media bagi kontributor, batasi perintah berdampak hanya Admin, pisahkan audit penuh (`GET /api/v1/audit` → Admin) dan audit sendiri (`GET /api/v1/audit/me` → semua peran terotentikasi).
    4. Tulis uji `SEC-T01` (`apps/server/test/security.test.ts`, skrip `pnpm test:security`) lebih dulu agar terbukti gagal sebelum kode ditulis: matriks lengkap rute × `{tanpa sesi, user, contributor, admin}`, pengujian izin grup, pengujian perintah berdampak vs ringan, kepemilikan hapus media, serta verifikasi rute tak terdaftar → `403` dan gagal validasi registrasi.
    5. Perbarui pengujian integrasi lama (`apps/server/test/server.test.ts`) agar menyertakan sesi Admin pada rute CMS/metrics yang kini terlindungi, tambahkan pemeriksaan validasi rute ke alur build/lint, lalu jalankan `lint`, `typecheck`, `test`, `test:contract`, dan `test:security`.
- [x] **SK0-2 `safeJoin` dan penyajian statis** (SF-02, SV-12): ganti `/assets/*` dengan `safeJoin` (atau serahkan ke Caddy `file_server`); terapkan `safeJoin` pada semua jalur berkas. Selesai bila: SEC-T02 hijau (termasuk `curl --path-as-is` dan `%2e%2e%2f`).
  - **Rencana singkat SK0-2 (2026-12-02):**
    1. Buat modul tunggal `apps/server/src/security/safe-join.ts` berisi `PathTraversalError`, `safeJoin(baseDir, relPath)` (menolak byte NUL, backslash, segmen `..`, path absolut, URL-encoded traversal, serta memverifikasi `resolve(base, rel).startsWith(resolve(base) + sep)`), dan `safeJoinExistingFile(baseDir, relPath)` (termasuk validasi `realpathSync` anti-symlink escape dan `isFile()`).
    2. Ganti penyajian `/assets/*`, `/`, `/favicon.ico`, dan fallback SPA pada `apps/server/src/app.ts` agar memakai `safeJoinExistingFile` + streaming `createReadStream` (menghilangkan `readFileSync` pada `/assets/*`) dengan respons `403` untuk percobaan traversal dan `X-Content-Type-Options: nosniff`.
    3. Terapkan `safeJoin` pada seluruh jalur berkas server lainnya: `media/service.ts` (`syncExistingFiles`, `saveUploadedBuffer`, `getAssetStream`), `keys/service.ts`, dan `db/database.ts`.
    4. Tulis uji `SEC-T02` di `apps/server/test/security.test.ts` lebih dulu agar gagal pada kode rentan: uji unit `safeJoin` (termasuk symlink), uji `app.inject` dengan `%2e%2e%2f` / `..%2f` / `%00`, serta uji nyata `curl --path-as-is` terhadap listener HTTP lokal menuju `signing-key.json` dan `db.json`.
    5. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, lalu tandai `[x]` dan commit `SK0-2`.
- [x] **SK0-3 Unggahan aman** (SF-03/11, SV-10): tipe dari magic-bytes, ekstensi dari tipe, nama asli hanya metadata ter-sanitasi, streaming ke `.part`, batas per tipe, SVG/HTML ditolak. Selesai bila: SEC-T03 hijau. *(Menyatu dengan S0-6.)*
  - **Rencana singkat SK0-3 (2026-12-02):**
    1. Buat modul `apps/server/src/security/upload.ts`: detektor magic-bytes ketat (`jpeg, png, webp, gif, mp4, webm`; tolak eksplisit SVG/HTML/JS dan MIME palsu), sanitizer nama asli metadata (≤ 120 karakter, hapus karakter kontrol & traversal), batas ukuran per tipe (`50 MiB` gambar, `2 GiB` video), serta pemindai malware (deteksi EICAR built-in + eksekusi `clamdscan`/`clamscan` bila tersedia atau `CLAMAV_REQUIRED=true`).
    2. Perbarui `apps/server/src/media/service.ts`: tambah `saveUploadedStream()` dengan streaming langsung ke `media/.parts/<uuid>.part` (tanpa `toBuffer()`), perhitungan SHA-256 on-the-fly, pengecekan magic-bytes & batas ukuran saat streaming, `fsync` + `rename` atomik ke `safeJoin(mediaDir, <sha256>.<ext_dari_tipe>)`, pembersihan `.part` saat gagal/terputus, serta perbaiki `saveUploadedBuffer()` agar ekstensi juga tidak pernah diambil dari nama berkas klien (tutup SF-03 di seluruh jalur).
    3. Perbarui `POST /api/v1/media/upload` di `apps/server/src/app.ts` agar menggunakan `saveUploadedStream()` dan mengembalikan status `415`/`413`/`422` yang tepat tanpa membocorkan detail internal.
    4. Tulis uji `SEC-T03` di `apps/server/test/security.test.ts` lebih dulu agar gagal pada kode rentan: uji nama `x.a/../../b`, `x.html`, `x.svg`, MIME dipalsukan, berkas EICAR (polos & poliglot), ekstensi dari magic-bytes (`.exe` berisi MP4 → `.mp4`), sanitasi nama > 120 karakter, dan batas ukuran per tipe.
    5. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, lalu tandai `[x]` dan commit `SK0-3`.
- [x] **SK0-4 Hapus pendaftaran mandiri, CORS, proxy, CSRF** (SF-04..07, SV-03/06/07/08): hapus `/auth/register`; CORS dinonaktifkan; `trustProxy` daftar alamat; validasi `X-CSRF-Token` + `Origin` pada metode tak aman; cookie `__Host-session`. Selesai bila: SEC-T04..T08 hijau; CMS tetap berfungsi (uji E2E).
  - **Rencana singkat SK0-4 (2026-12-02):**
    1. Tulis uji `SEC-T04..T08` + uji E2E alur CMS (cookie `__Host-session`, CSRF token pada mutasi) di `apps/server/test/security.test.ts` lebih dulu agar terbukti gagal sebelum implementasi.
    2. Buat modul `apps/server/src/security/csrf.ts` berisi: helper cookie `__Host-session` (`Secure; HttpOnly; SameSite=Strict; Path=/`; mode HTTP dev lokal hanya lewat opt-in `ALLOW_INSECURE_DEV_COOKIE=true` pada `NODE_ENV=development`), validator CSRF waktu-konstan (`X-CSRF-Token` + `Origin`/`Referer` cocok dengan `Host`/`CMS_ORIGIN` + `Sec-Fetch-Site !== 'cross-site'`), serta `LoginThrottle` (5 gagal/15 menit per akun & IP → lockout eksponensial `429` + `Retry-After` + respons gagal seragam untuk `SEC-T06`).
    3. Perbarui `apps/server/src/config/index.ts`, `.env.example`, `apps/server/src/security/route-access.ts`, dan `apps/server/src/app.ts`: hapus rute `POST /api/v1/auth/register` (dan `OPTIONS *`), matikan `@fastify/cors` secara default, ganti `trustProxy: true` menjadi daftar alamat eksplisit dari `TRUST_PROXY` (default `false`) dan `HOST` default `127.0.0.1`, serta pastikan fallback SPA hanya untuk `GET` agar `POST /auth/register` dan `POST /api/v1/auth/register` selalu `404`.
    4. Perbarui CMS (`apps/cms/src/api/client.ts` & `apps/cms/src/App.tsx`): simpan dan kirim `X-CSRF-Token` pada setiap metode `POST/PUT/PATCH/DELETE` (termasuk unggah media), hapus tab/form pendaftaran mandiri, dan hapus kredensial bawaan ter-hardcode dari form login.
    5. Perbarui uji lama (`server.test.ts`, `cross-repo.test.ts`) untuk memakai `__Host-session` + `X-CSRF-Token` dan pembuatan akun oleh Admin, lalu jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo.
- [x] **SK0-5 Rahasia dan izin berkas** (SF-08, SV-14/15): produksi menolak start dengan nilai bawaan; `umask 077`, `data/` `0700`, `db.json` `0600`; `*_FILE` untuk rahasia. Selesai bila: SEC-T10, SEC-T11 hijau.
  - **Rencana singkat SK0-5 (2026-12-02):**
    1. Tulis uji `SEC-T10` (boot produksi menolak rahasia/sandi/CA fingerprint bawaan atau lemah; mendukung `*_FILE` dengan rahasia kuat) dan `SEC-T11` (izin direktori `data/` `0700`, berkas `db.json` & `signing-key.json` `0600`, `umask 077`, serta nol token perangkat plaintext di `db.json` setelah pairing & autentikasi perangkat sukses memakai hash waktu-konstan) di `apps/server/test/security.test.ts` agar terbukti gagal sebelum implementasi.
    2. Buat modul `apps/server/src/security/secrets.ts`: pembaca rahasia `*_FILE`, validator produksi fail-closed (`COOKIE_SECRET` ≥ 32 byte acak & bukan bawaan, `ADMIN_INITIAL_PASSWORD` ≥ 12 karakter bukan bawaan/sama username, `ROOT_CA_FINGERPRINT` SHA-256 64 hex non-placeholder), helper izin berkas (`applySecureProcessUmask`, `ensureSecureDir` `0700`, `writeSecureFile` `0600`), serta hashing & verifikasi waktu-konstan token perangkat (`hashDeviceToken`, `verifyDeviceToken`).
    3. Integrasikan `resolveSecretEnvFiles` & `validateProductionSecrets` di `config/index.ts` dan `app.ts`; terapkan `0700`/`0600` di `db/database.ts`, `keys/service.ts`, `media/service.ts` serta `umask(0o077)` di `index.ts` & `worker.ts`.
    4. Hapus penyimpanan token perangkat plaintext di `db.json`: `pairing/service.ts` menyimpan `device.token_hash` (SHA-256) dan menyerahkan token lewat cache sementara di memori saat long-poll (tidak ditulis ke `db.json`), `db/database.ts` memigrasikan `raw_token` lama → `token_hash` & menyaringnya saat `persist()`, dan `device-auth/middleware.ts` memverifikasi token perangkat dengan `verifyDeviceToken` waktu-konstan.
    5. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` pada kedua repo, tandai `[x]`, dan commit `SK0-5`.
- [x] **SK0-6 Matikan umpan update dan lindungi ops** (SF-10/12, SV-17/18): `/updates/*` → 204; `/metrics` butuh Admin/internal; `/healthz` minimal. Selesai bila: uji unit — `/metrics` tanpa sesi → 401, `/updates/*` → 204, `/healthz` hanya `{status,timestamp,database}`.
  - **Rencana singkat SK0-6 & Gerbang K0 (2026-12-03):**
    1. Tulis uji `SK0-6` (`/updates/*` → `204`, `/metrics` tanpa sesi → `401` & tidak diproksikan publik di Caddyfile, `/healthz` hanya `{status, timestamp, database}`, `/` tidak menaut ke `/metrics`) dan `SEC-T09` (seluruh header keamanan SV-09 + `Cache-Control: no-store` untuk API di aplikasi dan `Caddyfile`) pada `apps/server/test/security.test.ts` agar gagal lebih dulu (TDD Red).
    2. Buat modul `apps/server/src/security/headers.ts` untuk memasang seluruh header keamanan SV-09 (`CSP`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `COOP`, `HSTS`, `Cache-Control: no-store` untuk API) secara global di Fastify.
    3. Nonaktifkan umpan update tiruan (`updates/service.ts` mengembalikan `null`; tambah rute `GET /updates/*` → `204` di `app.ts` & `ROUTE_ACCESS`), minimalkan respons `ops/service.ts` `getHealth()` menjadi `{status, timestamp, database}`, hapus tautan `/metrics` dari halaman fallback `/`, pindahkan `<script>`/`<style>` inline dari `apps/cms/index.html` ke berkas eksternal agar patuh CSP ketat, serta perbarui `deploy/Caddyfile` (hapus `/metrics` publik & lengkapi header SV-09).
    4. Perbarui ekspektasi uji `server.test.ts` untuk `/updates/*` → `204`, lalu jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo.
    5. Susun laporan verifikasi Gerbang K0 (`signage-server/reports/k0.md`), tandai `SK0-6` `[x]`, dan commit.

**Gerbang K0:** SEC-T01..T11 hijau; laporan `reports/k0.md`; barulah Fase 0 (S0-*) dan penyebaran ke jaringan operasional.

### K1 — Pengerasan penuh
- [ ] **SK1-1 Autentikasi** (SF-09, SV-04/05): Argon2id + migrasi rehash; kebijakan sandi; pembatasan/penundaan eksponensial; TOTP wajib (rahasia terenkripsi, anti-replay, kode pemulihan); sesi persisten, rotasi, idle timeout, cabut-semua.
- [ ] **SK1-2 Header, TLS, rate limit** (SV-09/26/28, SC-01/09): `@fastify/rate-limit`, CSP/HSTS dll. di aplikasi dan Caddy, TLS 1.3 pada jalur node, batas koneksi WS.
- [ ] **SK1-3 Protokol v1.2 (jalur permintaan)** (SC-04/05/06/09/10): `X-Sig-Ver: 2` dengan **byte mentah badan** (`addContentTypeParser` menyimpan `rawBody`) + query + device id; TTL nonce 10 menit + penolakan `ts` sebelum waktu mulai server; `hello` ber-validasi; `seq`; `maxPayload`; skema `zod` ketat di semua rute node dan pesan WS; dukungan v1 dengan tanggal penghentian.
- [ ] **SK1-4 Manifest dan perintah bertanda tangan v1.2** (SC-07/08): `screen_id`, `serial` (kolom monoton per layar), `issued_at`; amplop perintah `{command_id, device_id, issued_at, expires_at}`; antrean perintah memuat kedaluwarsa; perintah berdampak hanya Admin.
- [ ] **SK1-5 Token dan pairing** (SC-15/17, S1-5): simpan hash token; rotasi 90 hari (`cmd.token.rotate`); pencabutan menutup WS seketika; verifikasi sidik jari di CMS; kode 8 karakter + rate limit.
- [ ] **SK1-6 Audit tahan-ubah dan peringatan** (SV-20/21/22, SC-21): rantai hash, peran DB tanpa UPDATE/DELETE, event keamanan, peringatan, redaksi log.
- [ ] **SK1-7 Kunci penandatangan** (SC-19): enkripsi saat istirahat, alat rotasi dengan tumpang-tindih, prosedur kompromi diuji.
- [ ] **SK1-8 Hardening deploy** (SV-16/23..27): compose (user non-root, read-only, cap_drop, secrets, jaringan internal), unit systemd tersandbox, Caddy, backup terenkripsi + uji restore, skrip hardening host (SSH, firewall, fail2ban, unattended-upgrades).
- [ ] **SK1-9 CI keamanan** (SV-19): `pnpm audit`, Trivy, gitleaks, SBOM CycloneDX, `pnpm test:security` (SEC-T01..T29); gagal pada High/Critical.
**Gerbang K1:** SEC-T01..T29 hijau; `testssl.sh`, ZAP baseline, `nmap` bersih; `reports/k1.md`.

### K2 — Lanjutan
- [ ] **SK2-1 Umpan update bertanda tangan** (SV-18): artefak + minisign luring; metadata `min_version/channel`; aktifkan kembali `/updates/*`. Pasangan: SN2-1.
- [ ] **SK2-2 Uji penetrasi internal + tinjauan model ancaman** (laporan `reports/pentest.md`); perbaiki temuan; ulangi tiap rilis mayor.

## Fase 0 — Hotfix ketahanan (kerjakan lebih dulu; node bergantung padanya)

- [x] **S0-1 Kontrak v1.1 + fixture** (`docs/PROTOCOL_CONTRACT.md`, `packages/protocol`)
  - Salin `PROTOCOL_CONTRACT.md` v1.1 (identik dengan repo node); tambah tipe `AuthErrorBody`/`AuthErrorCode`, fixture JSON per kode, skema respons `/healthz`.
  - Selesai bila: `pnpm test:contract` memvalidasi fixture; berkas kontrak identik byte-per-byte dengan repo node (`diff` kosong).
  - **Rencana singkat S0-1 (2026-12-03):**
    1. Tulis uji kontrak `S0-1` pada `packages/protocol/test/contract.test.ts` lebih dulu (TDD Red): memvalidasi 8 kode `AuthErrorCode` + `AuthErrorBody` dari `fixtures/auth-errors.json`, memvalidasi `fixtures/healthz.json` terhadap `healthzResponseSchema`, memvalidasi `EventKind` v1.1, serta memastikan `docs/PROTOCOL_CONTRACT.md` identik byte-per-byte dengan `signage-node`.
    2. Tambahkan `AuthErrorCode`, `AuthErrorBody`, `HealthzResponse`, `EventKind` v1.1 (`types.ts` & `schemas.ts`) dan berkas fixture JSON (`fixtures/auth-errors.json`, `fixtures/healthz.json`) pada `signage-server/packages/protocol` serta sinkronkan identik ke `signage-node/packages/protocol`.
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo + cek `diff` kosong, tandai `[x]`, dan commit `S0-1`.

- [x] **S0-2 `db.json` atomik** (S-02; `apps/server/src/db/database.ts`, `index.ts`)
  - Ganti `persist()` dengan penanda-kotor + `flush()` ter-debounce (500 ms) sesuai ARCHITECTURE §4.1: tmp → `fsync` → salin `.bak` → `rename` → `fsync` direktori, izin `0600`. `loadFromDisk()`: utama → `.bak` → **throw** (server menolak start dengan pesan jelas; jangan mulai kosong). Pindahkan `last_screenshot` ke `STORAGE_DIR/screenshots/<screen_id>.jpg` (tmp+rename); `Screen` menyimpan path/`last_screenshot_at`; migrasi sekali: bila `db.json` lama memuat `last_screenshot`, ekstrak ke berkas. `saveScreen` untuk heartbeat tidak memaksa tulis segera. `index.ts`: `db.flush()` pada SIGTERM/SIGINT.
  - Selesai bila: uji — (a) simulasi crash di tengah `flush` (potong `.tmp`/`db.json`) → boot memakai `.bak` dengan data valid; (b) kedua berkas rusak → proses keluar dengan kode ≠ 0 dan pesan jelas; (c) 1000 `saveScreen` dalam 1 dtk → ≤ 3 tulisan; (d) `db.json` tidak memuat base64. (T-10, T-19)
  - **Rencana singkat S0-2 (2026-12-03):**
    1. Tulis uji `apps/server/test/database.test.ts` lebih dulu (TDD Red) mencakup kriteria (a) recovery `.bak` saat `db.json` terpotong, (b) `throw` jelas saat `db.json` & `.bak` rusak, (c) 1000 `saveScreen` dalam 1 dtk → ≤ 3 tulisan disk, (d) ekstraksi/penyimpanan screenshot ke `screenshots/<id>.jpg` (tmp+rename) + migrasi `db.json` lama sehingga `db.json` bebas base64.
    2. Perbarui `apps/server/src/db/types.ts` (tambah `last_screenshot_path`) dan `apps/server/src/db/database.ts`: ganti `persist()` dengan `markDirty()` + `flush()` ter-debounce 500 ms atomik (`db.json.<pid>.tmp` → `fsync` → `.bak` → `rename` → `fsync` dir, `0600`), `loadFromDisk()` dengan fallback `.bak` lalu `throw` fail-closed, `saveScreenScreenshot()` / `readScreenScreenshotDataUrl()` + migrasi base64 sekali jalan, serta `close()` untuk flush final.
    3. Perbarui `apps/server/src/app.ts` (`POST /api/v1/player/uploads`, `GET /api/v1/screens/:id/screenshot`, hook `onClose` -> `db.close()`), `realtime/service.ts` (`screenshot`), dan `index.ts` (`db.flush()` pada `SIGTERM`/`SIGINT`).
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo, tandai `[x]`, dan commit `S0-2`.

- [x] **S0-3 Satu penulis state** (S-03; `worker.ts`)
  - Hapus `new Database(...)` + penulisan di worker; hapus pemeriksa offline ganda (tetap di `RealtimeService`). Worker hanya tugas berkas (pembersihan nonce kadaluarsa dipindah ke `app`).
  - Selesai bila: dua proses (`app`+`worker`) berjalan bersamaan dan pairing baru tidak pernah hilang (uji integrasi); `grep` tidak menemukan `new Database` di `worker.ts`.
  - **Rencana singkat S0-3 (2026-12-03):**
    1. Tulis uji `apps/server/test/worker.test.ts` lebih dulu (TDD Red): (a) cek statis `worker.ts` tidak mengandung `new Database`, `saveScreen`, atau penulisan `db.json`; (b) uji pemeliharaan berkas `runFileMaintenance()` membersihkan `.part` yatim tanpa menyentuh `db.json` atau media aktif; (c) uji integrasi dua proses nyata (`app` + child process `worker`) berjalan serentak pada `STORAGE_DIR` yang sama sambil melakukan pairing perangkat baru dan verifikasi data pairing tidak pernah tertimpa/hilang saat muat ulang.
    2. Hapus `Database` dan loop pemeriksa offline ganda dari `apps/server/src/worker.ts`; jadikan worker khusus pemeliharaan berkas (`media/.parts/*.part` yatim).
    3. Pindahkan pembersihan nonce kadaluarsa berkala (`db.cleanExpiredNonces()`) ke `apps/server/src/app.ts` (dibersihkan pada hook `onClose`).
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, tandai `[x]`, dan commit `S0-3`.

- [x] **S0-4 Perbaikan WebSocket** (S-04; `realtime/service.ts`)
  - `hello` menutup klien lama (`terminate`/close 4000); `close` hanya menghapus entri bila `clients.get(id)?.ws === ws`; lacak `pong` (`lastPongAt`), tutup bila > 2×`WS_PING_INTERVAL_SECONDS`; `deliverPendingCommands` mencari klien milik soket saat ini.
  - Selesai bila: uji — node membuka soket B sebelum soket A (lama) ditutup, lalu A ditutup → `manifest.changed` dan perintah tertunda tetap tiba di B (T-22); soket tanpa pong ditutup ≤ 50 dtk.
  - **Rencana singkat S0-4 (2026-12-03):**
    1. Tulis uji `apps/server/test/realtime.test.ts` lebih dulu (TDD Red): (a) T-22 end-to-end dengan soket WebSocket nyata pada `buildApp` — soket B dibuka dan mengirim `hello` sebelum soket A ditutup, A ditutup dengan kode `4000` (`replaced`), penutupan A tidak menghapus B, lalu `manifest.changed` dan perintah tertunda tetap tiba di B; (b) `deliverPendingCommands` hanya mengirim ke soket aktif saat ini dan tidak menandai terkirim bila soket bukan pemilik aktif; (c) pelacakan `pong` (`lastPongAt`): soket tanpa `pong` ditutup ≤ 50 detik (`2 × WS_PING_INTERVAL_SECONDS`), sedangkan soket yang membalas `pong` tetap hidup melampaui 50 detik, dan soket yang berhenti membalas `pong` setelah sebelumnya hidup ditutup ≤ 50 detik sejak `pong` terakhir.
    2. Perbarui `apps/server/src/realtime/service.ts`: pada `hello`, tutup soket lama dengan kode `4000` (`replaced`) / `terminate` jika perlu dan bersihkan timer-nya; pada `close`, hapus entri `clients` hanya bila `this.clients.get(deviceId)?.ws === ws`; tambahkan pelacakan `lastPongAt` + `isAlive` pada event `pong` dan terminasi otomatis bila tidak membalas dalam `2 × WS_PING_INTERVAL_SECONDS`; pastikan `deliverPendingCommands` memverifikasi kepemilikan soket aktif; bersihkan seluruh timer pada `close()` (dan panggil dari hook `onClose` di `app.ts`).
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo, tandai `[x]`, dan commit `S0-4`.

- [x] **S0-5 Kode galat autentikasi & validasi `hello`** (S-05, S-07; `device-auth/middleware.ts`, `realtime/service.ts`)
  - Fungsi `deny(status, code, error)` → `{error, code, server_time}`; tabel kode di kontrak §3; rute `/player/manifest`: 404 `device_not_paired`. `hello`: validasi `|now−ts|` (samakan satuan dengan `X-Ts`, lihat OPEN_QUESTIONS Q-01), catat nonce; `welcome.heartbeat_s` dari `screen.policy.heartbeat_s`.
  - Selesai bila: uji kontrak per kode (7 kasus) lulus; `hello` dengan `ts` di luar toleransi ditolak; `hello` yang diputar ulang ditolak; klien lama (hanya membaca `error`) tetap berfungsi.
  - **Rencana singkat S0-5 (2026-12-03):**
    1. Tulis uji `apps/server/test/auth-errors-hello.test.ts` lebih dulu (TDD Red): validasi seluruh kode galat kontrak §3 (`bad_request_auth`, `clock_skew`, `device_not_found`, `device_revoked`, `invalid_token`, `bad_signature`, `nonce_reused`, dan `404 device_not_paired` pada `/api/v1/player/manifest`) terhadap `authErrorBodySchema` + `X-Server-Time` + kompatibilitas bidang `error` klien lama; validasi `hello.ts` (satuan kanonik detik + normalisasi kompatibilitas ms Q-01, penolakan di luar ±5 menit), penolakan replay `hello.nonce`, dan `welcome.heartbeat_s` dari `screen.policy.heartbeat_s`.
    2. Perbarui `apps/server/src/device-auth/middleware.ts` dengan helper `deny(status, code, error)` → `{ error, code, server_time }` dan perbarui `GET /api/v1/player/manifest` di `apps/server/src/app.ts` agar mengembalikan `404 { error, code: 'device_not_paired', server_time }`.
    3. Perbarui `apps/server/src/realtime/service.ts` agar `hello` memvalidasi `|now − ts| ≤ CLOCK_SKEW_TOLERANCE_SECONDS`, memeriksa & mencatat `hello.nonce` anti-replay pada `db`, serta mengisi `welcome.heartbeat_s` dari `screen.policy.heartbeat_s` (default `HEARTBEAT_INTERVAL_SECONDS`). Catat resolusi `Q-01` di `docs/OPEN_QUESTIONS.md`.
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo, tandai `[x]`, dan commit `S0-5`.

- [x] **S0-6 `Range` benar & unggahan atomik** (S-09; `media/service.ts`, `app.ts`)
  - Parser `bytes=a-b|a-|-n`; klem `end`; 416 hanya bila `a>=size` atau `a>b`; unggahan streaming ke `<sha>.<ext>.part` → hash → `fsync` → `rename` (tanpa `writeFileSync` seluruh buffer); `ETag`/`Accept-Ranges`/`Content-Length` konsisten.
  - Selesai bila: tabel uji Range (≥10 kasus termasuk `bytes=0-`, `bytes=-500`, `bytes=900-9999` pada berkas 1000 B) lulus; unggahan 100 MB tidak menaikkan RSS > 50 MB; pemutusan tengah-unggahan tidak meninggalkan berkas bernama hash.
  - **Rencana singkat S0-6 (2026-12-03):**
    1. Tulis uji `apps/server/test/media-range-upload.test.ts` lebih dulu (TDD Red): tabel uji 15 kasus `Range` (`bytes=0-`, `bytes=0-0`, `bytes=0-99`, `bytes=500-`, `bytes=999-`, `bytes=-500`, `bytes=-1`, `bytes=-5000`, `bytes=900-9999`, `bytes=1000-`, `bytes=1000-1050`, `bytes=500-200`, `bytes=-0`, unit non-bytes, dan tanpa Range) pada berkas 1000 B melalui `GET /api/v1/player/assets/:id` dengan verifikasi header (`Content-Range`, `Content-Length`, `Accept-Ranges: bytes`, `ETag`) & potongan byte eksak; uji unggahan streaming 100 MB (kenaikan RSS < 50 MB); uji pemutusan tengah-unggahan tidak meninggalkan berkas bernama hash atau `.part`; serta uji statis tanpa `writeFileSync` langsung di `media/service.ts`.
    2. Implementasikan `parseByteRange()` sesuai RFC 9110 / kontrak §8 pada `apps/server/src/media/service.ts` dan perbarui `getAssetStream()` + handler `GET /api/v1/player/assets/:id` di `apps/server/src/app.ts` agar status 416 mengembalikan badan kosong (`stream: null`) serta header konsisten.
    3. Optimalkan pemindaian EICAR pada `saveUploadedStream()` agar zero-copy per chunk dan ubah `saveUploadedBuffer()` agar juga menulis atomik via `.part` + `fsync` + `rename` (hapus `writeFileSync`).
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo, tandai `[x]`, dan commit `S0-6`.

- [ ] **S0-7 `/healthz` & `/metrics`** (S-11, AS-25; `ops/service.ts`, `app.ts`, `Caddyfile`)
  - `/healthz`: `{status, timestamp, uptime_s, database}`; `503` bila repository tidak sehat; tanpa auth, tanpa data layar. `/metrics`: butuh sesi admin atau hanya jaringan internal (Caddy tidak mem-proksi publik).
  - Selesai bila: uji — mematikan repository menghasilkan 503; node-sim memperoleh offset jam dari `/healthz`.

- [ ] **S0-8 Uji injeksi galat server** (`tools/fault`, `pnpm test:fault`): `kill -9` saat flush, DB rusak, dua soket, 50 klien serentak, putus jaringan. Selesai bila hijau dan `reports/fase0.md` terisi.

**Gerbang Fase 0:** KS-1 (mode JSON), KS-2, KS-3, KS-5, KS-7 lulus; berpasangan dengan node N0-* lulus T-18..T-23.

## Fase 1 — PostgreSQL nyata, persistensi penuh, pengerasan, deploy

- [ ] **S1-1 Antarmuka `Repository`** (S-01; `src/db/repository.ts`): ekstrak antarmuka dari metode `Database` yang dipakai (`users, sessions, screens, groups, playlists, devices, pairings, media, nonces, events, proofOfPlay, audit, signingKeys, pendingCommands`); `JsonRepository` = kode S0-2; seluruh `app.ts`/service memakai antarmuka. Selesai bila: semua uji lama lulus tanpa perubahan perilaku; tidak ada import langsung `Database` konkret di service.
- [ ] **S1-2 `PgRepository`** (AS-22): `pg` Pool, migrasi berurutan dari `schema.sql` (periksa kecocokan dengan tipe di `db/types.ts`; buat migrasi 0001 dari skema yang ada, perbaiki bila berbeda), transaksi untuk operasi multi-entitas (pairing, publish), `LISTEN/NOTIFY` opsional, skrip migrasi data `db.json` → PG (`pnpm migrate:json-to-pg`, idempoten). Selesai bila: seluruh suite uji repositori lulus identik pada Json dan Pg (uji kontrak repositori); T-17 lulus.
- [ ] **S1-3 Persistensi penuh**: `events`, `proofOfPlay`, `sessions`, `pendingCommands`, `nonces` (TTL) di Pg; pada `JsonRepository` simpan `pendingCommands` dan `sessions` (berkas terpisah, atomik). Selesai bila: restart server tidak memutus sesi CMS (mode Pg) dan perintah antre tetap terkirim ke node yang kembali.
- [ ] **S1-4 Kesiapan PG**: server tidak keluar bila PG belum siap; coba ulang backoff; `/healthz` 503 `database:'down'` sampai siap; node tetap diarahkan `transient`. Selesai bila: start server sebelum PG → healthy otomatis setelah PG hidup (uji compose).
- [ ] **S1-5 Pengerasan pairing & token** (S-08): kode 8 karakter alfabet tanpa ambigu, `crypto.randomInt`; rate limit 10/menit/IP; simpan `token_hash` (SHA-256) bukan `raw_token` (migrasi: hash token lama; perangkat lama tetap valid); bandingkan constant-time. Selesai bila: uji brute force terbatas; perangkat lama tetap terautentikasi setelah migrasi.
- [ ] **S1-6 Konfigurasi produksi & deploy** (S-11, S-12): penolakan start di produksi bila `COOKIE_SECRET`/`ADMIN_INITIAL_PASSWORD` bawaan; `ROOT_CA_FINGERPRINT` dihitung dari sertifikat Caddy (`show-ca-fingerprint.sh` dibuat) ; sandi DB dari `.env`; perbaiki duplikasi volume compose; `deploy/signage-server.service`; `install.sh` mendukung mode bare-metal; `restore.sh`. Selesai bila: `docker compose config` valid; server menolak start dengan nilai bawaan (uji); `systemctl reboot` server → layanan hidup otomatis.
- [ ] **S1-7 SSE `/events`** (AS-29): implement (arah server→node + POST untuk node→server sesuai kontrak) atau hapus dari kontrak dan Caddyfile dengan ADR. Rekomendasi: implementasikan minimal. Selesai bila: uji node-sim jatuh ke SSE setelah 3 kegagalan WS.
- [ ] **S1-8 CMS: status & diagnosis perangkat**: tampilkan `identity_unknown`, `revoked`, `degraded`, ruang disk, suhu, `error_count`, screenshot (dari berkas). Selesai bila: tampil pada layar uji.

**Gerbang Fase 1:** KS-1..KS-7 lulus (mode Pg), T-07, T-10, T-17, T-19.

## Fase 2 — Fitur piSignage
- [ ] **S2-1 Jadwal & validitas di manifest** (S-10, AS-30): `schedule{rrule,start,end}`, `valid_from/valid_to`; hapus cadangan "semua media" (konfigurasi `manifest.fallback_all_media=false` default); uji manifest golden. Pasangan: N2-1.
- [ ] **S2-2 Umpan update & rollback**: metadata rilis, kanal `stable/canary`, tanda tangan kunci rilis terpisah. Pasangan: N2-2.
- [ ] **S2-3 Daya layar** (AS-31): `policy.power{windows[], tz}`, `cmd.power`, status `display.desired/actual`; UI jadwal di CMS. Pasangan: N2-3.
- [ ] **S2-4 Provisioning**: `enrollment_token` sekali pakai/berumur; auto-pair ke grup; mDNS `_signage._tcp`. Pasangan: N1-8.
- [ ] **S2-5 Pelaporan & peringatan**: aturan peringatan offline > X menit, `disk_low`, `watchdog_restart`, `update_rollback`.
