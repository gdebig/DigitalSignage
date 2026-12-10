# signage-server — Platform Digital Signage (Server & CMS)

Dokumen ini merangkum tujuan, struktur berkas, persyaratan sistem/hardware/jaringan, daftar pustaka dependensi, langkah-langkah instalasi, dan panduan lengkap konfigurasi jaringan LAN untuk menghubungkan `signage-server` dan `signage-node`.

> **Acuan Spesifikasi Teknis Lengkap**: Lihat [Specification Design Document (SDD)](../docs/SPECIFICATION_DESIGN_DOCUMENT.md) untuk detail arsitektur, ERD database, API specification, keamanan kriptografi, dan Bill of Materials dependensi *fresh installation*.

---

## 1. Tujuan Aplikasi
`signage-server` adalah sistem backend dan Content Management System (CMS) digital signage *on-premise* yang dirancang untuk mengelola konten dan menayangkannya ke 10–50+ layar display (*signage-node*) pada satu jaringan lokal (LAN) organisasi tanpa ketergantungan internet.

### Fitur Utama:
* **Autentikasi & Keamanan**: Login lokal berbasis hash password (Argon2id/scrypt), Multi-Factor Authentication (MFA) TOTP wajib bagi Admin, sesi cookie aman (`HttpOnly`, `SameSite=Strict`), dan proteksi CSRF.
* **Protokol Node Aman (Outbound-Only)**: Server tidak pernah membuka koneksi masuk ke node. Node membuka koneksi keluar ke port HTTP/HTTPS server. Seluruh permintaan REST `/api/v1/player/*` diverifikasi menggunakan tanda tangan perangkat ECDSA P-256 (format IEEE P1363, 64-byte base64url), toleransi jam server $\pm 5$ menit (`X-Ts`), dan proteksi anti-replay nonce (`X-Nonce`).
* **Registrasi & Pairing Layar**: Node mendaftar ke server, menghasilkan kode alfanumerik 6-karakter dan token QR; Admin melakukan pairing di CMS; node mengambil token perangkat melalui polling terotentikasi.
* **Manifest Bertanda Tangan Kriptografis (ES256)**: Manifest playlist per layar disusun deterministik menggunakan standar JSON Kanonikal RFC 8785 dan ditandatangani dengan algoritma ES256 menggunakan kunci server. Mendukung caching HTTP via `ETag` dan respons `304 Not Modified`.
* **Realtime Server & Notifikasi**: Komunikasi dua arah melalui WebSocket `/ws/player` (subprotokol `signage.v1`) dengan penegakan handshake `hello` $\le 5$ detik, ping interval 25 detik, pengiriman heartbeat periodik, perintah jarak jauh bertanda tangan (`cmd.reload`, `cmd.restart`, `cmd.screenshot`, `cmd.freeze`, dll.), deteksi otomatis node offline jika $> 90$ detik tanpa heartbeat, serta fallback ke SSE `/events`.
* **Layanan Aset Media**: Mendukung streaming video/gambar dengan HTTP Range request (respons 206 Partial Content), ETag, dan validasi token perangkat.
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

## 3. Prasyarat Hardware (Hardware Prerequisites)

Server bertindak sebagai pusat penyimpanan aset video/gambar, pengelola playlist, dan broker komunikasi real-time.

| Komponen | Spesifikasi Minimum (1–10 Node) | Spesifikasi Rekomendasi (10–50+ Node) |
|---|---|---|
| **Processor (CPU)** | Dual-Core 2.0 GHz (Intel Core i3 / AMD Ryzen 3 / ARMv8 64-bit e.g. Raspberry Pi 4/5 4GB) | Quad-Core 2.5 GHz+ (Intel Core i5/i7, AMD Ryzen 5/7, atau Intel Xeon / AMD EPYC) |
| **Memori (RAM)** | 4 GB RAM | 8 GB – 16 GB DDR4/DDR5 |
| **Media Penyimpanan (Disk)** | 32 GB SSD / NVMe (Sistem Operasi + Media Library dasar) | 128 GB – 512 GB NVMe SSD (High I/O throughput untuk melayani HTTP Range Request video simultan ke banyak layar) |
| **Antarmuka Jaringan (NIC)** | 100 Mbps Ethernet RJ45 | Gigabit Ethernet (1000BASE-T) 1 Gbps terhubung ke switch LAN gigabit |
| **Daya Listrik** | Standar PLN | Dilengkapi UPS (Uninterruptible Power Supply) agar database dan file tidak korup saat listrik padam mendadak |

---

## 4. Prasyarat Aplikasi & Daftar Dependency

### A. Prasyarat Sistem Operasi & Lingkungan
* **Sistem Operasi**:
  * **Linux (Direkomendasikan untuk Server Production)**: Ubuntu Server 22.04 / 24.04 LTS, Debian 12, Fedora Server 39+, Rocky Linux / AlmaLinux 9, atau Raspberry Pi OS 64-bit.
  * **Microsoft Windows**: Windows Server 2019/2022, Windows 10/11 Pro (64-bit).
  * **Apple macOS**: macOS 13 Ventura / 14 Sonoma / 15 Sequoia.
* **Node.js**: Versi **20.x LTS** atau **22.x LTS** (`>= 20.0.0`).
* **Package Manager**: **npm** (bawaan Node.js) atau **pnpm** (versi 9/10/12).
* **Git**: Diperlukan untuk melakukan kloning kode sumber repositori.

### B. Daftar Pustaka Dependensi (Runtime Libraries) & Fungsinya
| Pustaka / Modul | Versi | Fungsi & Peran dalam Sistem |
|---|---|---|
| `fastify` | ^4.28.1 | Web application framework backend berkinerja tinggi dengan overhead memori sangat rendah. |
| `@fastify/websocket` & `ws` | ^10.0.1 / ^8.18.0 | Komunikasi duplex real-time subprotokol `signage.v1` (telemetri, deteksi online/offline, dan remote command). |
| `@fastify/cors` | ^9.0.1 | Mengatur Cross-Origin Resource Sharing agar CMS dan player dapat melakukan request secara aman. |
| `@fastify/cookie` | ^9.4.0 | Enkripsi dan penanganan cookie sesi Administrator CMS bertanda tangan (`HttpOnly`, `SameSite=Strict`). |
| `@fastify/multipart` | ^8.3.0 | Menangani proses upload berkas video/gambar berukuran besar (ratusan MB hingga beberapa GB) ke media storage. |
| `@noble/hashes` | ^2.4.0 | Implementasi pure JavaScript untuk kalkulasi SHA-256 dan PBKDF2 universal untuk integritas file dan verifikasi hash password. |
| `zod` | ^3.24.2 | Validasi skema runtime data (REST payload, manifest, dan WebSocket framing) sesuai kontrak `PROTOCOL_CONTRACT.md`. |
| `node:crypto` | Bawaan Node | Penandatanganan kriptografis ES256 (NIST P-256) manifes JSON kanonikal RFC 8785 dan enkripsi AES-256-GCM. |
| `react` & `react-dom` | ^18.3.1 | Library antarmuka Single Page Application (SPA) Admin Web CMS. |
| `vite` | ^5.4.14 | Build tool dan bundler frontend modern untuk CMS. |

---

## 5. Langkah-langkah Instalasi

### Langkah 1: Kloning Repositori dari GitHub
Buka terminal pada komputer server Anda dan jalankan:
```bash
git clone https://github.com/gdebig/DigitalSignage.git
cd DigitalSignage/signage-server
```

### Langkah 2: Menginstal Dependensi Sistem Berdasarkan OS

#### A. Ubuntu / Debian / Raspberry Pi OS 64-bit:
```bash
sudo apt update && sudo apt install -y curl git build-essential
# Pasang Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

#### B. Fedora / Rocky Linux / RHEL:
```bash
sudo dnf install -y curl git gcc-c++ make
sudo dnf module install -y nodejs:20/common
# Atau unduh NodeSource Node.js 22
```

#### C. Microsoft Windows:
1. Unduh dan instal installer **Node.js LTS** (versi 20 atau 22) dari situs resmi [nodejs.org](https://nodejs.org/).
2. Pastikan opsi *"Add to PATH"* dicentang saat instalasi.

#### D. Apple macOS:
```bash
brew install node@22 git
```

### Langkah 3: Menginstal Dependensi Node.js Proyek
Jalankan perintah berikut di direktori `signage-server`:
```bash
npm install
# Atau jika menggunakan pnpm:
pnpm install
```

### Langkah 4: Melakukan Kompilasi Berkas Produksi (Build)
Kompilasi backend TypeScript dan frontend SPA CMS ke berkas siap pakai:
```bash
npm run build
# Atau jika menggunakan pnpm:
pnpm build
```
*(Seluruh hasil kompilasi akan berada di folder `apps/server/dist` dan `apps/cms/dist`).*

---

## 6. Langkah-langkah Konfigurasi Koneksi Jaringan LAN

Agar komputer layar (`signage-node`) dapat terhubung dengan lancar ke `signage-server` melalui jaringan LAN, ikuti langkah-langkah konfigurasi berikut:

### A. Mengetahui Alamat IP LAN Server
Server harus memiliki alamat IP lokal tetap (*Static IP* atau *DHCP Reservation* di router) agar display node tidak kehilangan koneksi saat router restart.

* **Linux (Ubuntu / Fedora / Raspberry Pi)**:
  ```bash
  ip -br addr show
  # atau:
  hostname -I
  ```
  *Contoh output:* `192.168.1.100` atau `10.0.0.50` (catat IP ini).

* **Microsoft Windows**:
  Buka PowerShell atau Command Prompt, lalu ketik:
  ```cmd
  ipconfig
  ```
  *Cari baris `IPv4 Address` pada Ethernet adapter atau Wi-Fi (misal: `192.168.1.100`).*

* **Apple macOS**:
  ```bash
  ipconfig getifaddr en0
  ```

---

### B. Menyiapkan File Konfigurasi `.env`
Salin template konfigurasi bare-metal:
```bash
cp .env.example .env
```
Buat kunci acak kuat terlebih dahulu menggunakan OpenSSL:
```bash
openssl rand -hex 32   # untuk COOKIE_SECRET (dan opsional SECRETS_KEY)
```
Buka file `.env` dan pastikan parameter berikut terkonfigurasi dengan benar:
```env
# WAJIB: Atur HOST ke 0.0.0.0 agar server dapat diakses dari IP LAN (gunakan 127.0.0.1 hanya di belakang reverse proxy lokal)
HOST=0.0.0.0

# Port layanan server (default: 3000; bisa diganti mis. 8000 / 8080)
PORT=3000

# Lingkungan produksi (mengaktifkan validasi rahasia SV-14)
NODE_ENV=production

# Mode keamanan node <-> server: 0 = LAN HTTP (default), 1 = wajib HTTPS + Root CA pinning
SECURE_CONNECTION=0

# Wajib true bila CMS diakses lewat http://<IP_LAN>:<PORT> tanpa HTTPS (hapus/set false bila pakai HTTPS)
ALLOW_INSECURE_DEV_COOKIE=true

# Folder penyimpanan aset video, gambar, dan database lokal
STORAGE_DIR=./data

# Kunci rahasia enkripsi sesi cookie admin (WAJIB acak >= 32 byte, bukan nilai bawaan/placeholder)
COOKIE_SECRET=<tempel-hasil-openssl-rand-hex-32>

# Opsional: kunci enkripsi tetap untuk signing-key.json & TOTP (jika kosong, memakai COOKIE_SECRET; jangan diubah setelah produksi berjalan)
# SECRETS_KEY=<tempel-hasil-openssl-rand-hex-32>

# Kosongkan saat SECURE_CONNECTION=0 (LAN HTTP); wajib 64-hex SHA-256 Root CA saat SECURE_CONNECTION=1
ROOT_CA_FINGERPRINT=

# Kredensial awal Administrator CMS (WAJIB >= 12 karakter, tidak sama dengan username, dan BUKAN Admin123456! saat NODE_ENV=production)
ADMIN_INITIAL_USERNAME=admin
ADMIN_INITIAL_PASSWORD=<sandi-kuat-minimal-12-karakter>
```
*(Untuk mengganti port sekali jalan tanpa mengedit `.env`, jalankan `HOST=0.0.0.0 PORT=8000 npm start` atau `HOST=0.0.0.0 PORT=8000 pnpm start`.)*

---

### C. Membuka Port pada Firewall Komputer Server (Inbound Rule)
Server menerima koneksi masuk pada port **3000 TCP**. Buka port ini di firewall OS server Anda:

* **Ubuntu / Debian (UFW)**:
  ```bash
  sudo ufw allow 3000/tcp comment 'Digital Signage Server'
  sudo ufw reload
  sudo ufw status
  ```

* **Fedora / RHEL / CentOS (firewalld)**:
  ```bash
  sudo firewall-cmd --permanent --add-port=3000/tcp
  sudo firewall-cmd --reload
  ```

* **Microsoft Windows (Windows Defender Firewall)**:
  Jalankan perintah PowerShell berikut dengan hak akses Administrator:
  ```powershell
  New-NetFirewallRule -DisplayName "Digital Signage Server Port 3000" -Direction Inbound -LocalPort 3000 -Protocol TCP -Action Allow
  ```
  *Atau lewat GUI: Control Panel -> Windows Defender Firewall -> Advanced Settings -> Inbound Rules -> New Rule -> Port -> TCP 3000 -> Allow the connection.*

* **Apple macOS**:
  Buka *System Settings* -> *Network* -> *Firewall* -> Tambahkan node atau izinkan koneksi masuk untuk port 3000.

---

### D. Menjalankan Server di Lingkungan Production (Latar Belakang / Background)

#### Opsi 1: Menggunakan PM2 Process Manager (Paling Direkomendasikan)
PM2 memastikan server otomatis menyala kembali jika komputer mati/restart atau jika terjadi error tak terduga.
```bash
# 1. Pasang PM2 secara global
sudo npm install -g pm2

# 2. Jalankan aplikasi server
pm2 start apps/server/dist/index.js --name "signage-server"

# 3. Konfigurasikan agar otomatis start saat booting OS
pm2 startup
pm2 save
```
Perintah pengelolaan PM2:
* Melihat status: `pm2 status`
* Melihat log real-time: `pm2 logs signage-server`
* Me-restart server: `pm2 restart signage-server`
* Menghentikan server: `pm2 stop signage-server`

#### Opsi 2: Menggunakan Systemd Service (Linux Native)
Buat file service:
```bash
sudo nano /etc/systemd/system/signage-server.service
```
Isi dengan konfigurasi berikut (sesuaikan path direktori dan user):
```ini
[Unit]
Description=Digital Signage Server Service
After=network.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/DigitalSignage/signage-server
ExecStart=/usr/bin/node apps/server/dist/index.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```
Aktifkan dan jalankan service:
```bash
sudo systemctl daemon-reload
sudo systemctl enable signage-server
sudo systemctl start signage-server
sudo systemctl status signage-server
```

#### Opsi 3: Menggunakan Docker Compose
```bash
cd deploy
docker compose up -d
```

---

### E. Mengakses Admin Web CMS & Alur Pairing Layar
1. Buka browser pada komputer operator di jaringan LAN yang sama:
   ```
   http://<IP_LAN_SERVER>:3000/
   ```
   *(Contoh: `http://192.168.1.100:3000/`)*.
2. Masuk menggunakan `ADMIN_INITIAL_USERNAME` dan `ADMIN_INITIAL_PASSWORD` yang diatur pada `.env`, serta selesaikan Captcha 5 karakter.
3. Buka menu **"Kelompok & Layar"**:
   * Buat Kelompok Layar (contoh: *Layar Utama*, *Food Court*, *Lantai 2*).
   * Buat Playlist dan unggah video/gambar pada menu **"Media Library"**.
   * Tugaskan Playlist ke Kelompok Layar.
4. Saat teknisi menyalakan `signage-node` di layar display, node akan menampilkan **Kode Pairing 8-Karakter** (misal: `K7X9-9P2M`).
5. Pada CMS di menu **"Kelompok & Layar"**, klik tombol **"Pasangkan Layar"**, masukkan kode 8-karakter tersebut, lalu pilih kelompok layar.
6. Server akan langsung mengotorisasi node, mendistribusikan playlist bertanda tangan digital ES256, dan node akan langsung memutar video secara otonom.

---

## 7. Cara Menghentikan Server (Stop Service)

* **Jika dijalankan dengan `npm start` di terminal**: Tekan kombinasi tombol `Ctrl + C`.
* **Jika dijalankan dengan PM2**: `pm2 stop signage-server`.
* **Jika dijalankan dengan Systemd**: `sudo systemctl stop signage-server`.
* **Jika dijalankan dengan Docker**: `cd deploy && docker compose down`.
* **Perintah Cepat Mematikan Proses**:
  ```bash
  # Linux / macOS:
  npm run stop
  # Windows PowerShell:
  Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*apps/server*" } | Stop-Process -Force
  ```

---

## 8. Troubleshooting & Sinkronisasi Instalasi di Mesin Baru

| Gejala / Error | Penyebab | Solusi |
| :--- | :--- | :--- |
| **`curl http://127.0.0.1:<PORT>` berhasil, tetapi `curl http://<IP_LAN>:<PORT>` gagal (`Failed to connect`)** | `HOST` di `.env` masih `127.0.0.1` (atau tidak diisi sehingga memakai default loopback `127.0.0.1`). | Set `HOST=0.0.0.0` di `.env`, restart server, pastikan log menampilkan `Server listening on http://0.0.0.0:<PORT>`, dan buka port di firewall (`sudo ufw allow <PORT>/tcp`). |
| **Login CMS lewat `http://<IP_LAN>:<PORT>` gagal menyimpan sesi / kembali ke halaman login** | Browser menolak cookie `Secure` pada IP non-localhost lewat HTTP biasa. | Pastikan `SECURE_CONNECTION=0` dan `ALLOW_INSECURE_DEV_COOKIE=true` di `.env` (kosongkan `CMS_ORIGIN` atau samakan persis dengan `http://<IP_LAN>:<PORT>`), lalu restart server. |
| **Error `[SV-14] Boot produksi ditolak`** (`COOKIE_SECRET`, `ADMIN_INITIAL_PASSWORD`, `ROOT_CA_FINGERPRINT`) | `NODE_ENV=production` menolak rahasia bawaan/placeholder. | Generate `COOKIE_SECRET` dengan `openssl rand -hex 32`; isi `ADMIN_INITIAL_PASSWORD` kuat ≥ 12 karakter bukan `Admin123456!`; kosongkan `ROOT_CA_FINGERPRINT=` bila `SECURE_CONNECTION=0`, atau isi 64-hex SHA-256 Root CA bila `SECURE_CONNECTION=1`. |
| **`ROOT_CA_FINGERPRINT` tetap ditolak meski dikosongkan** | Folder `apps/server/dist/` masih hasil build versi lama sebelum fitur `SECURE_CONNECTION=0`. | Sinkronkan repo dari GitHub (`git pull origin main`) lalu jalankan `pnpm build` / `npm run build` ulang. |
| **Error `Unsupported state or unable to authenticate data` di `decryptPrivatePem` (`KeyService`)** | `COOKIE_SECRET` atau `SECRETS_KEY` diganti setelah `data/signing-key.json` sempat dibuat dengan kunci lama. | Build terbaru otomatis memigrasi kunci bawaan dev ke kunci produksi baru. Jika berasal dari kunci kustom berbeda dan belum ada node produksi yang ter-pairing, hapus `rm -f data/signing-key.json` lalu start ulang. Setelah berjalan di produksi, jaga agar `SECRETS_KEY` / `COOKIE_SECRET` tidak berubah. |
| **Ingin mengganti port selain `3000`** | Port default adalah `3000`. | Atur `PORT=<port_baru>` di `.env` (atau override via terminal: `HOST=0.0.0.0 PORT=8000 npm start`), buka port pada firewall, dan masukkan `http://<IP_LAN>:<port_baru>` di `signage-node`. *(Jika menjalankan dev server CMS terpisah `pnpm start:cms`, sesuaikan target proxy di `apps/cms/vite.config.ts`.)* |

### Sinkronisasi Pembaruan dari GitHub di Mesin Server
File `.env`, `data/db.json`, `data/signing-key.json`, dan `data/media/*` diabaikan oleh `.gitignore` sehingga aman saat `git pull` / `git reset`:
```bash
cd /path/to/DigitalSignage/signage-server
npm run stop

cd /path/to/DigitalSignage
git pull origin main
# Jika terjadi bentrok file runtime lokal (mis. nonces.json / sessions.json):
# rm -f signage-server/data/nonces.json signage-server/data/sessions.json
# git fetch origin && git reset --hard origin/main

cd /path/to/DigitalSignage/signage-server
pnpm install --frozen-lockfile   # atau: npm install
pnpm build                       # atau: npm run build
pnpm start                       # atau: npm start
```
