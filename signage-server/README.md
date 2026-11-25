# signage-server — Platform Digital Signage (Server & CMS)

Dokumen ini merangkum tujuan, struktur berkas, persyaratan sistem/lingkungan, konfigurasi, dan panduan menjalankan aplikasi `signage-server`.

---

## 1. Tujuan Aplikasi
`signage-server` adalah sistem backend dan Content Management System (CMS) digital signage *on-premise* yang dirancang untuk mengelola konten dan menayangkannya ke 10–15 layar display (node) pada satu jaringan lokal (LAN) organisasi.

### Fitur Utama:
* **Autentikasi & Keamanan**: Login lokal berbasis hash password (Argon2id/scrypt), Multi-Factor Authentication (MFA) TOTP wajib bagi Admin, sesi cookie aman (`HttpOnly`, `SameSite=Strict`), dan proteksi CSRF.
* **Protokol Node Aman (Outbound-Only)**: Server tidak pernah membuka koneksi masuk ke node. Node membuka koneksi keluar ke HTTPS 443. Seluruh permintaan REST `/api/v1/player/*` diverifikasi menggunakan tanda tangan perangkat ECDSA P-256 (format IEEE P1363, 64-byte base64url), toleransi jam server $\pm 5$ menit (`X-Ts`), dan proteksi anti-replay nonce (`X-Nonce`).
* **Registrasi & Pairing Layar**: Node mendaftar ke server, menghasilkan kode alfanumerik 6-karakter dan token QR; Admin melakukan pairing di CMS; node mengambil token perangkat melalui polling terotentikasi.
* **Manifest Bertanda Tangan Kriptografis (ES256)**: Manifest playlist per layar disusun deterministik menggunakan standar JSON Kanonikal RFC 8785 dan ditandatangani dengan algoritma ES256 menggunakan kunci server. Mendukung caching HTTP via `ETag` dan respons `304 Not Modified`.
* **Realtime Server & Notifikasi**: Komunikasi dua arah melalui WebSocket `/ws/player` (subprotokol `signage.v1`) dengan penegakan handshake `hello` $\le 5$ detik, ping interval 25 detik, pengiriman heartbeat periodik, perintah jarak jauh bertanda tangan (`cmd.reload`, `cmd.restart`, `cmd.screenshot`, `cmd.freeze`, dll.), deteksi otomatis node offline jika $> 90$ detik tanpa heartbeat, serta fallback ke SSE `/events`.
* **Layanan Aset Media**: Mendukung streaming video/gambar dengan HTTP Range request (respons 206 Partial Content), ETag, dan validasi token perangkat.
* **Umpan Pembaruan (Tauri Updater)**: Endpoint `/updates/:platform/latest` kompatibel dengan updater plugin Tauri desktop shell.
* **Admin Web CMS (SPA)**: Single Page Application modern (React + Vite + TypeScript) terintegrasi langsung di port server (`http://localhost:3000`). Fitur lengkap mencakup pemantauan layar, manajemen kelompok layar (Screen Groups), manajemen playlist video dengan durasi kustom per item, penugasan playlist (berdasarkan kelompok atau override spesifik layar), pairing perangkat, pengunggahan media, audit log, dan verifikasi sertifikat Root CA internal.
* **Manajemen Kelompok & Playlist**:
  * **Kelompok Layar (Groups)**: Mengelompokkan layar display (misal *Lantai 1*, *Lantai 2*, *Food Court*) sehingga seluruh layar dalam kelompok otomatis menayangkan playlist video yang sama.
  * **Playlist Video**: Membuat dan menyusun playlist dari media library, mengatur urutan dan durasi tayang (detik) per video.
  * **Hierarki Penugasan**: Layar dapat mewarisi playlist dari kelompoknya, atau diberikan playlist khusus (*override*) yang berbeda dari kelompoknya.
  * **CRUD Layar & Kelompok**: Menambah, mengubah nama/kelompok, dan menghapus layar maupun kelompok secara real-time.

---

## 2. Struktur Direktori dan Berkas
```
signage-server/
├── apps/
│   ├── server/                      # Proses Backend Fastify REST + Realtime WebSocket/SSE
│   │   ├── src/
│   │   │   ├── auth/                # Layanan hash password, TOTP MFA, sesi, RBAC
│   │   │   ├── config/              # Validasi variabel lingkungan (Zod) & konstanta protokol
│   │   │   ├── db/                  # Model data, skema DDL PostgreSQL 16 & in-memory repository
│   │   │   ├── device-auth/         # Middleware verifikasi tanda tangan ECDSA P-256 P1363 & nonce
│   │   │   ├── keys/                # Manajemen kunci penandatangan ES256 server (JWK export & rotasi)
│   │   │   ├── manifest/            # Kompilasi & penandatanganan manifest JSON RFC 8785
│   │   │   ├── media/               # Penyimpanan aset, kalkulasi SHA-256, HTTP Range stream
│   │   │   ├── ops/                 # Health check (/healthz) dan pemantauan memori (/metrics)
│   │   │   ├── pairing/             # Registrasi node, kode pairing, verifikasi token
│   │   │   ├── realtime/            # Pengelola WebSocket /ws/player, deteksi offline 90 detik
│   │   │   ├── updates/             # Umpan rilis pembaruan Tauri updater
│   │   │   ├── app.ts               # Inisialisasi Fastify, plugin, dan routing rute REST/WS
│   │   │   └── index.ts             # Entrypoint server backend
│   │   ├── test/                    # Uji integrasi end-to-end backend
│   │   ├── package.json
│   │   └── tsconfig.json
│   └── cms/                         # Admin Web CMS Single Page Application
│       ├── src/
│       │   ├── api/                 # Klien HTTP terotentikasi
│       │   ├── App.tsx              # Komponen utama antarmuka layar, media, audit, dan CA setup
│       │   └── main.tsx             # Entrypoint React 18
│       ├── index.html
│       ├── vite.config.ts
│       ├── package.json
│       └── tsconfig.json
├── packages/
│   ├── protocol/                    # Tipe TypeScript, JSON Schema, kriptografi, RFC 8785 (shared)
│   └── engine/                      # Parser & evaluasi RRULE dan playlist scheduler (shared)
├── deploy/                          # Konfigurasi containerization dan pemeliharaan
│   ├── compose.yaml                 # Docker Compose (proxy Caddy, app, worker, PostgreSQL 16)
│   ├── Caddyfile                    # Reverse proxy Caddy, TLS Internal CA, routing
│   ├── Dockerfile                   # Multi-stage Docker build untuk aplikasi backend
│   ├── .env.example                 # Contoh variabel lingkungan server
│   ├── install.sh                   # Skrip instalasi teknisi otomatis di Ubuntu Server
│   ├── backup.sh                    # Skrip pencadangan PostgreSQL terjadwal
│   ├── restore.sh                   # Skrip pemulihan database
│   └── show-ca-fingerprint.sh       # Skrip penampil sidik jari SHA-256 Root CA
├── docs/                            # Dokumentasi arsitektur, PRD, pengujian, keputusan teknis
├── package.json                     # Root pnpm monorepo
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## 3. Persyaratan Sistem & Dependensi

### Persyaratan Lingkungan (Environment):
* **Sistem Operasi**: Linux (Ubuntu 22.04 LTS / 24.04 LTS direkomendasikan) atau sistem POSIX yang kompatibel.
* **Node.js**: Versi **22 LTS** (`>= 22.0.0`).
* **Package Manager**: **pnpm** versi **10 / 11 / 12** (`pnpm -v`).
* **Docker & Docker Compose**: Docker Engine `>= 24.0` dan Docker Compose v2 (untuk deployment produksi).
* **Basis Data**: PostgreSQL 16 (tersedia otomatis melalui Docker Compose).

### Dependensi Pustaka Utama:
* **Backend**: `fastify`, `@fastify/websocket`, `@fastify/cookie`, `@fastify/cors`, `@fastify/multipart`, `ws`, `zod`, `pg`.
* **Frontend CMS**: `react`, `react-dom`, `vite`, `@vitejs/plugin-react`.
* **Kriptografi & Standar**: `node:crypto` (P-256, ES256, SHA-256, HMAC-SHA1 TOTP, PBKDF2), RFC 8785 JCS implementation.
* **Testing**: `vitest`, `typescript`.

---

## 4. Konfigurasi Aplikasi

Konfigurasi aplikasi diatur melalui berkas `.env` (salin dari `deploy/.env.example`):

| Variabel | Tipe / Default | Keterangan |
|---|---|---|
| `PORT` | `number` (3000) | Port listener Fastify backend |
| `HOST` | `string` (`0.0.0.0`) | Alamat bind host |
| `NODE_ENV` | `development` / `production` | Lingkungan eksekusi |
| `DATABASE_URL` | `string` | Koneksi PostgreSQL (`postgres://user:pass@host:5432/db`) |
| `STORAGE_DIR` | `string` (`./data`) | Lokasi penyimpanan berkas media dan cache |
| `COOKIE_SECRET` | `string` (min. 32 karakter) | Kunci enkripsi cookie sesi |
| `ROOT_CA_FINGERPRINT`| `string` (SHA-256 hex) | Sidik jari Root CA internal Caddy |
| `ADMIN_INITIAL_USERNAME` | `string` (`admin`) | Username default akun Administrator |
| `ADMIN_INITIAL_PASSWORD` | `string` (`Admin123456!`) | Password awal Administrator |

---

## 5. Panduan Menjalankan & Menghentikan Aplikasi

### A. Menjalankan untuk Pengembangan Lokal (Development)

1. **Instal dependensi dan kompilasi**:
   ```bash
   cd signage-server
   pnpm install
   pnpm build
   ```

2. **Memulai Backend Server**:
   ```bash
   # Opsi 1: Menggunakan npm script
   pnpm start

   # Opsi 2: Menggunakan skrip cepat
   ./start.sh
   ```
   *Backend akan berjalan di `http://localhost:3000`.*

3. **Memulai Admin Web CMS SPA (di terminal terpisah)**:
   ```bash
   pnpm start:cms
   ```
   *Buka browser di `http://localhost:5173`.*

4. **Menghentikan Aplikasi (Local/Dev)**:
   * **Jika berjalan di latar depan (foreground)**: Tekan `Ctrl + C`. Server akan menangkap sinyal `SIGINT` dan menutup koneksi secara bersih (*graceful shutdown*).
   * **Jika berjalan di latar belakang (background)**:
     ```bash
     # Menggunakan npm script
     pnpm stop

     # Atau menggunakan skrip
     ./stop.sh
     ```

---

### B. Menjalankan di Lingkungan Produksi (Docker Compose)

1. **Masuk ke folder deployment**:
   ```bash
   cd signage-server/deploy
   cp .env.example .env
   ```

2. **Memulai Layanan (Caddy, App, Worker, PostgreSQL)**:
   ```bash
   # Dari folder signage-server/deploy:
   docker compose up -d

   # Atau dari root signage-server:
   pnpm start:prod
   ```

3. **Memeriksa Status & Log**:
   ```bash
   docker compose ps
   docker compose logs -f app
   ```

4. **Menghentikan Layanan (Docker Compose)**:
   ```bash
   # Dari root signage-server:
   pnpm stop:prod

   # Atau dari folder deploy/:
   ./stop.sh       # atau: docker compose down
   ```

