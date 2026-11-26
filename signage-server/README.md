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
* **Node.js**: Versi **20.x LTS** atau **22.x LTS** (`>= 20.0.0`).
* **Package Manager**: **npm** (bawaan Node.js) atau **pnpm** versi 9/10/12.
* **Basis Data**: In-memory DB / SQLite (bawaan) atau PostgreSQL 16 (untuk skala multi-node / HA).

### Rincian Pustaka Dependensi (Libraries):
* **Fastify & Plugin Web**:
  * `fastify` (^4.28.1): Web engine berkinerja tinggi.
  * `@fastify/websocket` (^10.0.1) & `ws` (^8.18.0): Komunikasi duplex real-time subprotokol `signage.v1`.
  * `@fastify/cors` (^9.0.1): Keamanan CORS untuk akses CMS & player.
  * `@fastify/cookie` (^9.4.0): Manajemen sesi cookie HttpOnly.
  * `@fastify/multipart` (^8.3.0): Penanganan upload berkas video/gambar berukuran besar ke media library.
* **Kriptografi & Validasi**:
  * `@noble/hashes` (^2.4.0): Hashing SHA-256 dan PBKDF2 universal.
  * `zod` (^3.24.2): Validasi skema runtime data sesuai `PROTOCOL_CONTRACT.md`.
  * `node:crypto`: Penandatanganan ES256 (P-256) manifes JSON kanonikal RFC 8785.
* **Frontend CMS**:
  * `react` & `react-dom` (^18.3.1), `vite` (^5.4.14).

---

## 4. Panduan Instalasi Dependensi Berdasarkan Platform OS

### A. Linux (Ubuntu, Debian, Fedora, CentOS/RHEL)
1. **Ubuntu / Debian**:
   ```bash
   sudo apt update && sudo apt install -y curl git build-essential
   # Pasang Node.js 22 LTS
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt install -y nodejs
   ```
2. **Fedora / RHEL / Rocky Linux**:
   ```bash
   sudo dnf install -y curl git gcc-c++ make
   sudo dnf module install -y nodejs:20/common # atau pasang nodejs 22
   ```
3. **Instal Dependensi Proyek**:
   ```bash
   cd signage-server
   npm install
   # Atau jika menggunakan pnpm: pnpm install
   ```

### B. Microsoft Windows (Windows 10 / 11 / Server)
1. Unduh dan instal **Node.js LTS** (versi 20 atau 22) dari situs resmi [nodejs.org](https://nodejs.org/).
2. Buka **Command Prompt (cmd)** atau **PowerShell**:
   ```powershell
   cd \path\to\DigitalSignage\signage-server
   npm install
   # Atau jika menggunakan pnpm: pnpm install
   ```

### C. Apple macOS (Intel & Apple Silicon M1/M2/M3)
1. Pasang Node.js menggunakan Homebrew atau installer resmi:
   ```bash
   brew install node@22
   ```
2. Instal dependensi:
   ```bash
   cd /path/to/DigitalSignage/signage-server
   npm install
   # Atau jika menggunakan pnpm: pnpm install
   ```

---

## 5. Panduan Menjalankan & Menghentikan Aplikasi (Run & Stop)

### A. Menjalankan Menggunakan Perintah `npm` (Semua Platform)

1. **Build Produksi**:
   ```bash
   cd signage-server
   npm run build
   ```
2. **Menjalankan Server**:
   ```bash
   npm start
   ```
   * *Server dan Admin CMS akan aktif di `http://localhost:3000` (atau IP LAN port 3000).*
   * *Aplikasi otomatis menyajikan API backend sekaligus Single Page Application (SPA) CMS.*

3. **Menjalankan CMS Mode Pengembangan (Vite HMR)**:
   ```bash
   npm run start:cms
   ```

### B. Cara Menghentikan Server (Stop Service)

#### 1. Jika Dijalankan di Terminal Aktif:
* Tekan tombol kombinasi **`Ctrl + C`**. Server akan menangkap sinyal `SIGINT` dan menutup koneksi secara bersih (*graceful shutdown*).

#### 2. Jika Dijalankan di Latar Belakang (Background Service):
* **Linux / macOS**:
  ```bash
  npm run stop
  # Atau perintah manual:
  pkill -f 'node apps/server/dist/index.js'
  ```
* **Microsoft Windows (PowerShell)**:
  ```powershell
  Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*apps/server*" } | Stop-Process -Force
  ```
* **Menggunakan Process Manager PM2 (Rekomendasi Production)**:
  ```bash
  # Menjalankan
  pm2 start apps/server/dist/index.js --name "signage-server"
  # Menghentikan
  pm2 stop signage-server
  # Restart
  pm2 restart signage-server
  ```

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

