# SECURITY — signage-server (v1.0)

Spesifikasi keamanan sisi server. Komunikasi dengan node: `SECURITY_PROTOCOL.md` (identik di kedua repo). Keamanan node: `signage-node/docs/SECURITY.md`. Dasar: audit kode 2026-12-01 (hanya `apps/server/src` yang dibaca; CMS React belum diaudit).

## 1. Prinsip
Default-tolak; hak akses minimum; pertahanan berlapis; gagal aman (fail-closed); semua tindakan berdampak tercatat; tidak ada rahasia di kode, git, image, atau log. **Tidak ada fitur baru dikerahkan ke jaringan produksi sebelum Fase K0 selesai.**

## 2. Temuan audit keamanan (terverifikasi dari kode)
| ID | Sev. | Temuan | Bukti | Perbaikan |
|---|---|---|---|---|
| **SF-01** | **Kritis** | **Rute CMS tanpa autentikasi/otorisasi.** `requireAdmin` hanya dipanggil pada rute `/users*`. Rute `GET/POST/PUT/DELETE` `/screens`, `/groups`, `/playlists`, `/media` (termasuk **unggah** dan hapus), `/screens/:id/pair|unpair|commands`, `/groups/:id/reload`, `/audit`, `/proofofplay`, `/screens/:id/screenshot` tidak memeriksa sesi; satu-satunya `addHook` ada pada rute node. | `app.ts`: tidak ada `onRequest` global; pemeriksaan sesi hanya di `/auth/*` dan `/users*` | Hook `onRequest` default-tolak + allowlist publik + matriks RBAC (SV-01, SV-02) |
| **SF-02** | **Kritis** | **Potensi baca berkas sembarang di `/assets/*`**: `join(cmsDistPath,'assets', <wildcard>)` tanpa memastikan hasil berada di dalam `assets/`. Param wildcard didekode sebelum dipakai; `..%2f` dapat mengarah ke `data/signing-key.json` atau `data/db.json`. *(Perlu dikonfirmasi dengan uji `curl --path-as-is`.)* | `app.ts` ±baris 158–177 | `safeJoin` + penolakan (SV-12); sajikan statis lewat Caddy |
| **SF-03** | **Kritis** | **Potensi penulisan berkas di luar `media/`**: ekstensi berkas unggahan diambil dari nama berkas klien (`name.split('.').pop()`) lalu disambung ke nama berkas dan di-`join`; nilai seperti `x.a/../../b` dinormalisasi `join` keluar direktori. | `media/service.ts` `saveUploadedBuffer` | Ekstensi dari tipe terdeteksi, bukan nama klien (SV-10) |
| **SF-04** | Tinggi | **Pendaftaran mandiri publik** `POST /auth/register` membuat akun `contributor`; bertentangan dengan AGENTS (#5/#6: akun dibuat Admin). Kata sandi minimal 6 karakter. | `app.ts` ±baris 300–385 | Nonaktifkan; akun hanya oleh Admin (SV-03) |
| **SF-05** | Tinggi | **CSRF tidak ditegakkan**: token CSRF dibuat dan dikembalikan tetapi tidak diperiksa di rute mana pun. | grep `csrf` hanya pada pembuatan/respons | SV-06 |
| **SF-06** | Tinggi | **CORS `origin:true, credentials:true`** memantulkan setiap Origin. | `app.ts` ±baris 60 | SV-07 |
| **SF-07** | Tinggi | **`trustProxy: true`**, aplikasi `HOST=0.0.0.0` di `.env.example`: `X-Forwarded-For` dapat dipalsukan bila port 3000 terjangkau langsung (merusak pembatasan laju/audit IP). | `app.ts`, `.env.example` | SV-08 |
| **SF-08** | Tinggi | **Rahasia dan kredensial bawaan** (cookie secret, `Admin123456!`, sidik jari CA penanda-tempat, sandi PG di compose); `db.json` ditulis dengan izin bawaan (0644) memuat hash sandi, **token perangkat plaintext**, rahasia TOTP plaintext. | `config/index.ts`, `db/database.ts`, `compose.yaml` | SV-14..SV-16 |
| **SF-09** | Tinggi | **Autentikasi lemah**: hash `scrypt` (bukan Argon2id seperti aturan), tanpa pembatasan percobaan/penguncian akun (hanya captcha), TOTP opsional dan tanpa perlindungan replay, sesi di memori 24 jam tanpa batas idle, tanpa rotasi sesi. | `auth/service.ts`, `app.ts` | SV-03..SV-05 |
| **SF-10** | Tinggi | **Umpan update tidak aman**: `getLatestUpdate` mengembalikan versi tetap dan **tanda tangan tiruan**; `RELEASE_SIGNING_KEY` tidak dipakai. | `updates/service.ts` | SV-18; node WAJIB menonaktifkan updater (ND-17) sampai selesai |
| **SF-11** | Sedang | **Unggahan**: MIME dari klien, tanpa deteksi isi, seluruh berkas ke memori (batas 1 GB; `bodyLimit` global 50 MB), tanpa ClamAV; berpotensi XSS tersimpan bila berkas HTML/SVG disajikan di origin CMS. | `app.ts`, `media/service.ts` | SV-10, SV-11 |
| **SF-12** | Sedang | **`/metrics` dan `/healthz` tanpa autentikasi** dan `/metrics` diproksikan publik oleh Caddy; `/metrics` membuka jumlah layar/media. | `app.ts`, `Caddyfile` | SV-17 |
| **SF-13** | Sedang | **Tanpa header keamanan di aplikasi** (hanya di Caddy), tanpa CSP untuk CMS; halaman `/` menaut ke `/metrics`. | `app.ts` | SV-09 |
| **SF-14** | Sedang | **Audit lemah**: tersimpan hanya 200 terakhir, dapat ditimpa, tidak tahan-ubah; banyak tindakan admin tidak tercatat (rute CMS di SF-01). | `db/database.ts` | SV-20 |
| **SF-15** | Sedang | **Screenshot tak terbatas** dari node disimpan sebagai base64 di objek layar (DoS memori/disk; data sensitif). | `player/uploads`, WS `screenshot` | SC-09, SV-13 |
| **SF-16** | Rendah | Pemeriksaan token perangkat memakai `!==` (bukan waktu-konstan); tanda tangan dihitung atas `JSON.stringify(req.body)` (lihat SC-04). | `device-auth/middleware.ts` | SC-04, SC-15 |

## 3. Persyaratan

### 3.1 Kontrol akses
- **SV-01 Default-tolak.** Hook `onRequest` global: setiap rute **wajib** terdaftar di tabel `routeAccess` dengan salah satu kelas `public | device | session:<peran>`. Rute tak terdaftar → `403`. Uji otomatis memastikan tiap rute di `app.ts` ada di tabel (gagal build bila tidak).
  Rute **public** (satu-satunya): `GET /healthz`, `GET /api/v1/config/fingerprint`, `GET /api/v1/auth/captcha`, `POST /api/v1/auth/login`, `POST /api/v1/player/register`, `GET /api/v1/player/pairing/:id` (token Poll), berkas statis CMS, `GET /updates/:platform/latest` (hanya metadata bertanda tangan).
- **SV-02 RBAC.**

  | Sumber daya / aksi | Admin | Kontributor | User (pengamat) |
  |---|:-:|:-:|:-:|
  | Kelola pengguna, peran, reset sandi, kunci/rotasi, update, `cmd.reset/migrate/reboot/token.rotate` | ✔ | ✖ | ✖ |
  | Pair/unpair/cabut perangkat, hapus layar/grup | ✔ | ✖ | ✖ |
  | Unggah/hapus media, CRUD playlist, publikasi (pada grup yang diizinkan) | ✔ | ✔ (grup izin; hapus hanya miliknya) | ✖ |
  | Perintah ringan (`reload`, `screenshot`, `check`) | ✔ | ✔ (grup izin) | ✖ |
  | Baca layar, status, audit sendiri, screenshot | ✔ | ✔ | ✔ (grup izin) |
  | Baca audit penuh, `/metrics` | ✔ | ✖ | ✖ |
  Izin per grup layar ditegakkan di sisi server (bukan hanya UI).
- **SV-03 Akun.** `POST /auth/register` **dinonaktifkan** (hapus rute). Akun dibuat/dinonaktifkan hanya oleh Admin; sandi awal sekali pakai wajib diganti saat login pertama. Kebijakan sandi: ≥ 12 karakter, tolak daftar sandi umum (≥ 10 000 entri), tolak sama dengan username. Admin awal wajib mengganti sandi bawaan; produksi menolak start jika bawaan (SV-14).

### 3.2 Autentikasi dan sesi
- **SV-04 Hash sandi Argon2id** (m=64 MiB, t=3, p=1); migrasi: verifikasi `scrypt` lama lalu rehash saat login berhasil. Pembatasan: 5 gagal/15 menit per akun **dan** per IP → penundaan eksponensial (1, 2, 4… hingga 15 menit); respons seragam (tanpa enumerasi pengguna); captcha tetap setelah 3 gagal.
- **SV-05 MFA TOTP.** Wajib untuk Admin dan Kontributor; rahasia TOTP **dienkripsi** (AES-256-GCM, kunci `SECRETS_KEY` dari berkas); kode yang sudah dipakai (langkah waktu) ditolak (anti-replay); 10 kode pemulihan sekali pakai (disimpan hash). Sesi: ID acak 256 bit, **dirotasi saat login**, kedaluwarsa mutlak 8 jam dan idle 30 menit (Admin 15 menit), disimpan di PG/berkas persisten, dicabut semua saat sandi/peran berubah, endpoint "keluar dari semua perangkat".
- **SV-06 CSRF & Origin.** Semua metode tak aman (`POST/PUT/PATCH/DELETE`) wajib header `X-CSRF-Token` yang cocok dengan token sesi (waktu-konstan) **dan** `Origin`/`Host` yang cocok dengan origin CMS; `Sec-Fetch-Site` ≠ `cross-site`. Cookie: `__Host-session` (`Secure; HttpOnly; SameSite=Strict; Path=/`); mode HTTP hanya untuk pengembangan lokal.
- **SV-07 CORS.** Dinonaktifkan (CMS same-origin). Bila perlu, allowlist origin eksplisit, tanpa `origin:true`.
- **SV-08 Proksi tepercaya.** `trustProxy` hanya untuk alamat proxy (mis. `127.0.0.1`, subnet Docker `core`); aplikasi mengikat `127.0.0.1` (bare-metal) atau jaringan internal Docker; port 3000 tidak pernah dipublikasi.

### 3.3 Permukaan HTTP
- **SV-09 Header** (aplikasi **dan** Caddy): `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` (matikan kamera/mikrofon/geolokasi), `Cross-Origin-Opener-Policy: same-origin`, HSTS. `Cache-Control: no-store` untuk API.
- **SV-12 Jalur berkas.** Fungsi tunggal `safeJoin(base, rel)`: `resolve` lalu pastikan hasil diawali `base + sep`, tolak byte NUL dan segmen `..`; dipakai di semua penyajian/penulisan berkas. CMS statis disajikan oleh Caddy (`file_server`), bukan `readFileSync` dari aplikasi.
- **SV-13 Batas.** `bodyLimit` default 1 MiB; rute unggah media memakai batas sendiri; screenshot ≤ 2 MiB, tipe `image/jpeg|png` divalidasi magic-bytes dan disimpan sebagai berkas (bukan base64 di basis data); pagination wajib pada semua daftar.
- **SV-17 Ops.** `/healthz` publik hanya `{status, timestamp, database}`; `/metrics` dan detail lain memerlukan sesi Admin atau hanya jaringan internal; hapus tautan metrik dari halaman `/`.

### 3.4 Media dan konten
- **SV-10 Unggahan.** Streaming ke `.part` (bukan `toBuffer`); tipe ditentukan dari **magic bytes** (allowlist: `jpeg,png,webp,gif,mp4,webm`; dokumen dikonversi oleh worker); ekstensi disusun dari tipe terdeteksi; nama asli hanya disimpan sebagai metadata (disanitasi, ≤ 120 karakter); batas ukuran per tipe (mis. video 2 GiB, gambar 50 MiB); SVG/HTML/JS ditolak kecuali paket HTML5 yang dipaket, dipindai, dan disajikan dari origin terpisah dengan CSP ketat.
- **SV-11 Pemindaian.** ClamAV (`clamdscan`) pada setiap unggahan sebelum status `ready`; gagal pindai → karantina, bukan tayang. Worker snapshot web: egress terbatas, blokir alamat privat/link-local/metadata (anti-SSRF), tanpa kredensial.

### 3.5 Rahasia dan data
- **SV-14 Rahasia.** Dibaca dari lingkungan atau `*_FILE` (Docker secrets/`/etc/signage/secrets/*` `0400`). Produksi (`NODE_ENV=production`) **menolak start** bila: rahasia bawaan, `COOKIE_SECRET` < 32 byte acak, `ADMIN_INITIAL_PASSWORD` lemah/bawaan, `ROOT_CA_FINGERPRINT` penanda-tempat. Tidak ada rahasia di image, git, atau log; pemindaian `gitleaks` di CI.
- **SV-15 Data saat istirahat.** `data/` `0700`, berkas `0600` (umask 077); `db.json` hanya mode kecil/dev; kunci penandatangan dan rahasia TOTP terenkripsi (SC-19, SV-05); token perangkat hanya hash (SC-15); cadangan (`backup.sh`) **dienkripsi** (`age` atau `gpg`, kunci publik di server, privat luring) dan disalin ke media terpisah.
- **SV-16 Basis data.** PG hanya di jaringan `core`; peran terpisah `signage_app` (DML terbatas) dan `signage_migrate` (DDL); kata sandi dari secret; `scram-sha-256`; `ssl` internal bila lintas host; log kueri lambat tanpa parameter sensitif.

### 3.6 Pembaruan dan rantai pasok
- **SV-18 Umpan update.** Server hanya menyajikan artefak dan tanda tangan **minisign yang dibuat luring** dengan kunci rilis; server tidak memegang kunci privat rilis. Metadata memuat `version`, `min_version`, `sha256`, `signature`, `channel`. Hingga selesai: `/updates/*` mengembalikan `204` (menonaktifkan) dan node tidak memeriksa pembaruan.
- **SV-19 Rantai pasok.** `pnpm install --frozen-lockfile`; `pnpm audit --prod` dan Trivy (image + fs) di CI, gagal pada severity High/Critical; renovasi dependensi terjadwal; SBOM CycloneDX per rilis; image dasar disematkan dengan digest; build bukan root; tidak ada `postinstall` tak tepercaya (`pnpm.onlyBuiltDependencies` allowlist).

### 3.7 Audit, pemantauan, respons
- **SV-20 Audit tahan-ubah.** Tabel `audit_log` append-only dengan rantai hash (`hash = SHA-256(prev_hash ‖ record)`), peran DB aplikasi tanpa `UPDATE/DELETE`; tercatat: login (sukses/gagal), perubahan peran/sandi/MFA, pairing/unpair/cabut, publikasi, perintah (termasuk `actor`, `command_id`), perubahan konfigurasi/kunci, unggah/hapus media, event keamanan SC-21. Retensi 36 bulan; ekspor CSV; verifikasi rantai terjadwal harian.
- **SV-21 Peringatan.** Notifikasi (CMS + log) untuk: ≥ 5 login gagal beruntun, login admin dari IP baru, pairing baru, `cmd.reset/migrate` terkirim, perangkat dicabut, replay terdeteksi, rotasi kunci, rantai audit rusak, disk > 90%.
- **SV-22 Log.** JSON terstruktur; **dilarang** mencatat token, kata sandi, rahasia TOTP, `Authorization`, badan unggahan, screenshot; redaksi otomatis; izin `0640`; rotasi.

### 3.8 Host dan kontainer
- **SV-23 Host.** Ubuntu Server LTS minimal; `unattended-upgrades` (keamanan); SSH hanya kunci (`PasswordAuthentication no`, `PermitRootLogin no`, hanya dari subnet admin); `ufw`/`nftables` default-tolak masuk, izinkan `443/tcp` dari VLAN signage + subnet admin dan `22/tcp` dari subnet admin; `fail2ban` untuk SSH; `chrony` sebagai sumber waktu LAN; layanan tak terpakai dimatikan; akun layanan `signage` non-login.
- **SV-24 Kontainer.** `user: 10001`, `read_only: true` (+ `tmpfs`), `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, batas CPU/memori/pids, `restart: unless-stopped`, healthcheck; DB tanpa `ports`; Docker socket tidak dipasang; jaringan `core` `internal: true`.
- **SV-25 Systemd (bare-metal).** `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `CapabilityBoundingSet=`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `SystemCallFilter=@system-service`, `ReadWritePaths=/var/lib/signage-server`, `UMask=0077`.
- **SV-26 Caddy.** `protocols tls1.3` untuk jalur node; rate limit; hapus `Server` header; hanya rute yang diketahui diproksikan; `/metrics` internal saja.

### 3.9 Ketersediaan dan pemulihan
- **SV-27 Backup/restore** terenkripsi diuji berkala (uji pemulihan triwulan); RPO ≤ 24 jam, RTO ≤ 4 jam; salinan luring kunci penandatangan (terenkripsi) disimpan terpisah.
- **SV-28 Ketahanan DoS** (LAN): batas laju (SC-09), batas koneksi WS per IP (20) dan total (500), timeout permintaan, antrean unggahan dibatasi.

## 4. Prosedur insiden (ringkas)
| Kejadian | Langkah |
|---|---|
| Akun admin dicurigai bocor | Nonaktifkan akun, cabut semua sesi, reset sandi + MFA, tinjau audit 30 hari, ganti kunci penandatangan bila ada `cmd.*`/publikasi mencurigakan |
| Node dicuri/hilang | `Cabut perangkat` di CMS (token tak berlaku, WS ditutup), catat; node baru di-pair |
| Kunci penandatangan bocor | Terbitkan kunci baru, umumkan lewat manifest yang ditandatangani kunci lama (jika masih tepercaya), `cmd.migrate`/pair ulang bila tidak; cabut kunci lama; audit manifest yang diterbitkan |
| Kunci rilis bocor | Cabut dari node lewat update berisi kunci baru bertanda tangan luring, atau provisioning ulang fisik; hentikan umpan |
| Kompromi server | Isolasi dari jaringan, bangun ulang dari image bersih + pulihkan DB dari cadangan terverifikasi, rotasi semua rahasia/token, pair ulang node |
| `ca_fingerprint` berubah | Prosedur SC-20 |
Setelah insiden: tulis laporan di `reports/insiden-<tanggal>.md` dan perbarui model ancaman.

## 5. Uji keamanan (`pnpm test:security`)
| ID | Uji | Lulus bila |
|---|---|---|
| SEC-T01 | **Matriks akses otomatis**: untuk setiap rute × {tanpa sesi, User, Kontributor, Admin} | Sesuai SV-02; rute tak terdaftar gagal build |
| SEC-T02 | Path traversal `/assets/..%2f..%2fdata%2fsigning-key.json`, `curl --path-as-is` | 404/403, tidak ada isi berkas |
| SEC-T03 | Unggah dengan nama `x.a/../../b`, `x.html`, `x.svg`, MIME dipalsukan, berkas EICAR | Ditolak/karantina; tidak ada berkas di luar `media/`; ekstensi dari magic-bytes |
| SEC-T04 | CSRF: POST lintas-origin tanpa/dengan token salah | 403 |
| SEC-T05 | CORS dari origin asing | Tanpa `Access-Control-Allow-Origin` |
| SEC-T06 | Brute force login (50 percobaan) | Penundaan/penguncian; respons seragam |
| SEC-T07 | `POST /auth/register` | 404/405 |
| SEC-T08 | Spoof `X-Forwarded-For` langsung ke :3000 | Tidak terjangkau dari luar; header diabaikan |
| SEC-T09 | Header keamanan (`securityheaders`/skrip) | Semua SV-09 ada |
| SEC-T10 | Boot produksi dengan rahasia bawaan | Menolak start |
| SEC-T11 | Izin berkas `data/` | 0700/0600; tanpa token plaintext di `db.json` |
| SEC-T12 | Rantai audit: ubah satu baris | Verifikasi gagal dan peringatan |
| SEC-T13 | `pnpm audit`, Trivy, `gitleaks` | Tanpa High/Critical, tanpa rahasia |
| SEC-T14 | `testssl.sh` pada `:443` | TLS 1.3 saja (jalur node), tanpa cipher lemah |
| SEC-T15 | OWASP ZAP baseline terhadap CMS | Tanpa temuan Medium+ yang belum ditangani |
| SEC-T16 | `nmap` host server dari VLAN signage | Hanya 443 terbuka |
| SEC-T17 | Protokol: uji SEC-T20..T29 di `SECURITY_PROTOCOL` | lihat §6 |

## 6. Uji protokol (dijalankan di kedua sisi dengan `server-sim`)
| ID | Uji | Lulus bila |
|---|---|---|
| SEC-T20 | Putar ulang permintaan bertanda tangan (dalam 10 menit) | Ditolak `nonce_reused`; juga setelah restart server (SC-05) |
| SEC-T21 | Ubah satu byte badan/query | `bad_signature` |
| SEC-T22 | Token perangkat A dipakai dengan kunci B | Ditolak |
| SEC-T23 | Perintah untuk perangkat A diputar di perangkat B | Ditolak (audiens) |
| SEC-T24 | Perintah kedaluwarsa / `command_id` ganda | Ditolak |
| SEC-T25 | Manifest `serial` lebih lama | Ditolak, manifest aktif tetap |
| SEC-T26 | Server dengan CA lain / SAN salah | Node menolak koneksi |
| SEC-T27 | WS dari peramban (`Origin` ada); pesan >1 MiB; `seq` mundur | Ditolak/ditutup |
| SEC-T28 | Pairing: kode tebakan 100× | `429` setelah batas; verifikasi sidik jari wajib |
| SEC-T29 | Token dicabut saat WS aktif | WS ditutup ≤ 2 dtk |
