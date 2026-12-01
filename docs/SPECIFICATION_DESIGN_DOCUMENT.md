# Specification Design Document (SDD)
# Platform Digital Signage (`signage-server` & `signage-node`)

| Atribut Dokumen | Keterangan |
| :--- | :--- |
| **Nama Sistem** | Platform Digital Signage Enterprise On-Premise |
| **Komponen Utama** | `signage-server` (Backend API, Realtime Broker, Admin Web CMS) & `signage-node` (Player Core & Platform Shells) |
| **Versi Dokumen** | `1.1.0` (Production & Fresh-Install Ready) |
| **Status** | Final — Selaras dengan Implementasi Kode Sumber & `PROTOCOL_CONTRACT.md` |
| **Target Lingkungan** | Jaringan Lokal (LAN) On-Premise — Linux (Ubuntu/Debian/Fedora/Raspberry Pi OS 64-bit), Windows 10/11/Server, macOS, Android |
| **Referensi Normatif** | [PROTOCOL_CONTRACT.md](../signage-server/docs/PROTOCOL_CONTRACT.md), RFC 8785 (JCS), RFC 5545 (RRULE), IEEE P1363 |

---

## Daftar Isi
1. [Ringkasan Eksekutif & Ruang Lingkup](#1-ringkasan-eksekutif--ruang-lingkup)
2. [Arsitektur Sistem Tingkat Tinggi & Topologi Jaringan](#2-arsitektur-sistem-tingkat-tinggi--topologi-jaringan)
3. [Specification Design: `signage-server`](#3-specification-design-signage-server)
4. [Specification Design: `signage-node`](#4-specification-design-signage-node)
5. [Kontrak Protokol Komunikasi Server ↔ Node](#5-kontrak-protokol-komunikasi-server--node)
6. [Bill of Materials (BOM) Dependensi & Blueprint Fresh Installation](#6-bill-of-materials-bom-dependensi--blueprint-fresh-installation)
7. [Persyaratan Non-Fungsional, Operasional & Verifikasi Pengujian](#7-persyaratan-non-fungsional-operasional--verifikasi-pengujian)

---

## 1. Ringkasan Eksekutif & Ruang Lingkup

### 1.1 Tujuan Sistem
Platform Digital Signage adalah sistem manajemen dan penayangan konten multimedia *on-premise* yang dirancang untuk mengendalikan 10 hingga 50+ layar display (TV/Monitor 1080p–4K 16:9) secara terpusat pada jaringan lokal (LAN) organisasi tanpa ketergantungan koneksi internet publik.

### 1.2 Prinsip Arsitektur Utama
1. **Outbound-Only Node Connectivity**: `signage-server` tidak pernah menginisiasi koneksi masuk ke perangkat `signage-node`. Seluruh perangkat layar membuka koneksi keluar ke server (HTTP/HTTPS REST + WebSocket `/ws/player`), sehingga tidak ada port terbuka (*inbound listener*) pada komputer display.
2. **Offline-First & Autonomous Playback**: Setiap `signage-node` memverifikasi, mengunduh, dan menyimpan seluruh aset media (video/gambar) beserta manifes jadwal secara lokal (IndexedDB / SQLite + Filesystem). Apabila jaringan LAN terputus atau server dimatikan hingga $\ge 72$ jam, layar tetap menayangkan konten secara mulus tanpa jeda atau layar kosong (*blank screen*).
3. **End-to-End Cryptographic Integrity**:
   * Setiap permintaan REST dan handshake WebSocket dari node ditandatangani menggunakan kunci privat perangkat **ECDSA P-256 (format IEEE P1363 64-byte)** disertai stempel waktu terkoreksi (`X-Ts`, jendela $\pm 5$ menit) dan `X-Nonce` sekali pakai (*anti-replay*).
   * Setiap manifes playlist dan perintah jarak jauh (`cmd.*`) dari server dikanonikalisasi sesuai standar **RFC 8785 (JSON Canonicalization Scheme)** dan ditandatangani dengan algoritma **ES256** menggunakan kunci penandatangan persisten server (`signing-key.json`).
4. **Hexagonal Architecture (Player Core + Thin Shells)**: Logika inti penayangan, sinkronisasi atomik, jadwal RRULE, keamanan PIN, dan telemetri terpusat pada satu paket TypeScript universal (`@signage/player-core`) yang dibungkus oleh shell platform tipis (Native Browser Kiosk/PWA, Tauri 2 Desktop, dan Android Kotlin WebView).
5. **Fresh-Install Reproducibility**: Seluruh dependensi dideklarasikan secara eksplisit melalui manifest monorepo (`pnpm-workspace.yaml`, `package.json`, `pnpm-lock.yaml`, `Cargo.toml`, `Cargo.lock`). Artefak runtime (`db.json`, `signing-key.json`, direktori `data/media/`) dan hasil kompilasi (`dist/`, `target/`) tidak diunggah ke Git dan otomatis terbangun atau terinisialisasi bersih pada instalasi pertama.

---

## 2. Arsitektur Sistem Tingkat Tinggi & Topologi Jaringan

### 2.1 Diagram Arsitektur Keseluruhan

```mermaid
flowchart LR
    subgraph AdminLAN["Operator / Admin LAN"]
        AdminBrowser["Admin Browser (Chrome / Edge / Firefox)"]
    end

    subgraph ServerHost["Host Server (signage-server)"]
        Proxy["Reverse Proxy Caddy (Opsional TLS Internal :443) atau Direct Fastify (:3000)"]
        FastifyAPI["Fastify REST API + Static CMS SPA"]
        RealtimeWS["WebSocket Broker (/ws/player, signage.v1)"]
        Worker["Maintenance Worker (worker.js)"]
        StorageDB[("Database: JSON db.json / PostgreSQL 16")]
        MediaFS[("Media Storage (SHA-256 Files) + signing-key.json")]
    end

    subgraph DisplayNodes["Jaringan Layar Display (signage-node — Outbound-Only)"]
        Node1["Node 1: Mini PC / RPi (Browser Kiosk / Tauri 2)"]
        Node2["Node 2: Windows IoT (Edge Kiosk / Tauri 2)"]
        Node3["Node N: Android WebView Shell"]
    end

    AdminBrowser -->|"HTTP :3000 / HTTPS :443 (Cookie + CSRF)"| Proxy
    Proxy --> FastifyAPI
    Proxy --> RealtimeWS
    FastifyAPI --> StorageDB
    FastifyAPI --> MediaFS
    RealtimeWS --> StorageDB
    Worker --> StorageDB

    Node1 -->|"Outbound REST (ECDSA P-256) + WS /ws/player"| Proxy
    Node2 -->|"Outbound REST (ECDSA P-256) + WS /ws/player"| Proxy
    Node3 -->|"Outbound REST (ECDSA P-256) + WS /ws/player"| Proxy
```

### 2.2 Matriks Jaringan, Port & Firewall

| Komponen | Arah Koneksi | Port Default | Protokol | Fungsi | Kebutuhan Firewall |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`signage-server` (Bare-Metal / PM2)** | Inbound (Server Listen) | `3000` | TCP (HTTP/1.1, WebSocket) | API REST, Admin CMS SPA, Streaming Media (Range 206), WebSocket `/ws/player` | **Wajib dibuka** di firewall server (`HOST=0.0.0.0`) |
| **`signage-server` (Docker + Caddy TLS)** | Inbound (Server Listen) | `80`, `443` | TCP (HTTP→HTTPS, TLS 1.3, H2, WSS) | Reverse proxy TLS Internal CA untuk produksi HTTPS | **Wajib dibuka** di firewall server |
| **`signage-server` PostgreSQL (Opsional)** | Internal Only | `5432` | TCP | Database relasional pada jaringan internal Docker `core` | **Diblokir** dari jaringan eksternal |
| **`signage-node` Web Player Local Host** | Loopback Only | `5174` | TCP (HTTP localhost) | Menyajikan bundel UI player lokal ke peramban Kiosk pada mesin yang sama | **Tidak perlu dibuka** ke LAN |
| **`signage-node` ke `signage-server`** | **Outbound Only** | `3000` / `443` | TCP (HTTP/HTTPS + WS/WSS) | Registrasi, Pairing, Sync Manifest, Unduh Aset, Heartbeat, Remote Command | **0 port masuk dibuka** pada komputer node |

---

## 3. Specification Design: `signage-server`

### 3.1 Struktur Monorepo & Pemetaan Paket

```text
signage-server/
├── packages/
│   ├── protocol/           # @signage/protocol: Tipe kontrak, Zod schema, RFC 8785, ECDSA P1363, SHA-256
│   └── engine/             # @signage/engine: Evaluator RRULE (RFC 5545) & resolver jadwal playlist
├── apps/
│   ├── server/             # @signage/server: Backend Fastify REST + WebSocket + Static SPA Server + Worker
│   │   └── src/
│   │       ├── config/     # Zero-dependency .env loader & validasi Zod environment
│   │       ├── db/         # Dual storage: JSON persistence (db.json) & PostgreSQL 16 DDL (schema.sql)
│   │       ├── auth/       # Hash password scrypt, TOTP MFA, sesi cookie, RBAC, Captcha SVG anti-bot
│   │       ├── device-auth/# Middleware verifikasi ECDSA P-256 P1363, X-Ts (±5 mnt), X-Nonce anti-replay
│   │       ├── keys/       # Pengelola kunci ES256 persisten (data/signing-key.json)
│   │       ├── pairing/    # Registrasi perangkat, kode 6-karakter, QR token, long-poll pairing
│   │       ├── manifest/   # Kompilasi manifest (Override > Group > Fallback), RFC 8785, ES256, ETag
│   │       ├── media/      # Penyimpanan media berbasis SHA-256, sinkronisasi otomatis, HTTP 206 Range
│   │       ├── realtime/   # Broker WS /ws/player (signage.v1), hello 5s, ping 25s, offline detector 90s
│   │       ├── updates/    # Umpan rilis pembaruan format Tauri Updater (/updates/:platform/latest)
│   │       ├── ops/        # Endpoint /healthz & /metrics
│   │       ├── app.ts      # Komposisi aplikasi Fastify, plugin & routing
│   │       ├── index.ts    # Entrypoint server produksi + graceful shutdown (SIGINT/SIGTERM)
│   │       └── worker.ts   # Entrypoint background worker pemeliharaan (nonce & stale screen cleanup)
│   └── cms/                # @signage/cms: Admin Web CMS SPA (React 18 + Vite + TypeScript)
├── deploy/                 # Dockerfile, compose.yaml, Caddyfile, .env.example, install/backup/restore scripts
├── data/                   # Direktori penyimpanan runtime (dibuat otomatis; file runtime diabaikan Git)
├── .env.example            # Template konfigurasi bare-metal / PM2
├── package.json            # Root scripts & engine constraints
└── pnpm-workspace.yaml     # Konfigurasi workspace pnpm
```

### 3.2 Desain Subsistem & Layanan Inti Server

| Modul | Tanggung Jawab Teknis | Mekanisme & Jaminan Keamanan |
| :--- | :--- | :--- |
| **`config/index.ts`** | Memuat file `.env` secara otomatis (tanpa dependensi eksternal) dari cwd / root server / `deploy/.env`, lalu memvalidasi seluruh variabel via Zod. | Tidak menimpa variabel lingkungan yang diset eksplisit oleh OS/Docker; menyediakan nilai default aman untuk instalasi awal. |
| **`keys/service.ts`** | Membuat dan mengelola pasangan kunci ECDSA P-256 server untuk penandatanganan manifes dan perintah jarak jauh. | Pada *fresh install* produksi, otomatis men-generate kunci ES256 dan menyimpannya ke `${STORAGE_DIR}/signing-key.json` (izin berkas `0600`) agar restart server tidak memutus kepercayaan node yang telah di-pair. |
| **`auth/service.ts`** | Autentikasi operator/admin, manajemen sesi 24 jam, TOTP MFA (window $\pm 30$ detik), dan hirarki RBAC (`admin` > `contributor` > `user`). | Password di-hash menggunakan `scryptSync` dengan salt acak 16-byte + perbandingan `timingSafeEqual`; cookie `HttpOnly`, `SameSite=Lax/Strict`, `Path=/`, bertanda tangan `COOKIE_SECRET`. |
| **`auth/captcha.ts`** | Menghasilkan tantangan Captcha Anti-Bot berbasis vektor SVG (5 karakter alfanumerik anti-ambigu `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` dengan noise garis, titik, dan rotasi karakter). | Masa berlaku 5 menit, sekali pakai (*single-use delete on verify*), disertai header HTTP `Cache-Control: no-store, no-cache, must-revalidate` untuk mencegah caching peramban. |
| **`device-auth/middleware.ts`** | Memvalidasi setiap request REST node ke `/api/v1/player/*`. | Memverifikasi `Authorization: Device <token>`, status pencabutan (`revoked_at`), selisih waktu `X-Ts` ($\le 300$ detik), keunikan `X-Nonce` (status `409 Conflict` jika replay), dan tanda tangan `X-Sig` ECDSA P-256 P1363. Selalu menyisipkan header `X-Server-Time`. |
| **`manifest/service.ts`** | Menyusun manifes playlist deterministik per layar dengan prioritas: **1) Override Layar → 2) Playlist Kelompok → 3) Fallback Seluruh Media**. | Hash konten dihitung via SHA-256 atas JSON kanonikal RFC 8785, ditandatangani ES256, di-cache per layar dengan `ETag` (`W/"<version>"`), mendukung respons `304 Not Modified`. |
| **`media/service.ts`** | Menyimpan unggahan file hingga 1 GB dengan penamaan `<sha256>.<ext>` di `${STORAGE_DIR}/media/`. | Mendukung `Accept-Ranges: bytes` dan respons `206 Partial Content` untuk streaming video cepat dan resume unduhan; mengabaikan berkas tersembunyi (`.gitkeep`, dll.) saat sinkronisasi direktori. |
| **`realtime/service.ts`** | Mengelola koneksi WebSocket `/ws/player` (subprotokol `signage.v1`). | Menegakkan timeout handshake `hello` 5 detik, mengirim WebSocket `ping` tiap 25 detik, menyalurkan perintah bertanda tangan `cmd.*` (atau menyimpannya sebagai `pending_commands` jika offline), serta menjalankan *offline checker* tiap 15 detik (offline bila tanpa heartbeat $> 90$ detik). |

### 3.3 Model Data & Skema Basis Data

`signage-server` mendukung dua mode persistensi dengan model domain yang konsisten:
1. **Built-in Local JSON Persistence (`${STORAGE_DIR}/db.json`)**: Aktif otomatis pada *fresh install* tanpa perlu instalasi server database tambahan; otomatis menginisialisasi akun `admin` awal, grup default `Lobby & Resepsionis`, dan layar default `Layar Utama Lobby`.
2. **PostgreSQL 16 (`apps/server/src/db/schema.sql`)**: Skema relasional DDL lengkap beserta indeks (`idx_nonces_exp`, `idx_screens_device`, `idx_pop_screen_started`) untuk deployment Docker Compose skala besar.

```mermaid
erDiagram
    USERS ||--o{ SESSIONS : "memiliki"
    USERS ||--o{ AUDIT_LOG : "mencatat"
    SCREEN_GROUPS ||--o{ SCREENS : "mengelompokkan"
    PLAYLISTS ||--o{ SCREEN_GROUPS : "ditugaskan_ke"
    PLAYLISTS ||--o{ SCREENS : "override_layar"
    PLAYLISTS }o--o{ MEDIA : "berisi_item"
    DEVICES ||--o| SCREENS : "terpasang_pada"
    DEVICES ||--o{ PAIRINGS : "mendaftar"
    DEVICES ||--o{ NONCES : "anti_replay"
    DEVICES ||--o{ EVENTS : "melaporkan"
    SCREENS ||--o{ PROOF_OF_PLAY : "merekam"
    SCREENS ||--o{ PENDING_COMMANDS : "antrean_perintah"

    USERS {
        string id PK
        string username UK
        string password_hash
        string role
        boolean totp_enabled
        bigint created_at
    }
    SCREEN_GROUPS {
        string id PK
        string name
        string playlist_id FK
        bigint created_at
    }
    SCREENS {
        string id PK
        string name
        string group_id FK
        string playlist_id FK
        string device_id FK
        string orientation
        string timezone
        string status
        bigint last_heartbeat_at
        jsonb policy
        jsonb pin_verifier
    }
    DEVICES {
        string id PK
        jsonb public_key
        string token_hash
        bigint revoked_at
        string platform
        string mode
        string version
        jsonb capabilities
    }
    PLAYLISTS {
        string id PK
        string name
        jsonb items
        bigint updated_at
    }
    MEDIA {
        string id PK
        string name
        string type
        string mime
        bigint size
        string sha256
        string path
    }
```

### 3.4 Spesifikasi Antarmuka REST API & WebSocket

#### A. Autentikasi, Captcha & Manajemen Pengguna (CMS)
| Method | Endpoint | Akses | Deskripsi |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/v1/auth/captcha` | Publik | Menghasilkan `{ captcha_id, captcha_svg }` SVG anti-bot (header `Cache-Control: no-store`). |
| `POST` | `/api/v1/auth/login` | Publik | Verifikasi kredensial + Captcha (+ TOTP jika aktif), menerbitkan cookie `session_id` & CSRF token. |
| `POST` | `/api/v1/auth/register` | Publik | Pendaftaran akun baru role `contributor` dengan validasi Captcha. |
| `POST` | `/api/v1/auth/logout` | Sesi Aktif | Menghapus sesi dari server dan membersihkan cookie. |
| `GET` | `/api/v1/auth/me` | Publik/Sesi | Mengembalikan profil pengguna aktif atau `{ user: null }`. |
| `PUT` | `/api/v1/auth/profile` | Sesi Aktif | Memperbarui nama, email, dan kata sandi akun sendiri. |
| `GET` / `POST` | `/api/v1/users` | Admin | Melihat daftar atau membuat pengguna baru (RBAC). |
| `PUT` / `DELETE` | `/api/v1/users/:id` | Admin | Memperbarui peran/detail atau menghapus pengguna (mencegah hapus akun admin sendiri). |
| `POST` | `/api/v1/users/:id/reset-password` | Admin | Mengatur ulang kata sandi pengguna oleh Administrator. |

#### B. Manajemen Layar, Kelompok, Playlist, Media & Audit (CMS)
| Method | Endpoint | Deskripsi |
| :--- | :--- | :--- |
| `GET` / `POST` | `/api/v1/screens` | Daftar semua layar beserta status online/offline, atau tambah layar baru. |
| `GET` / `PUT` / `DELETE` | `/api/v1/screens/:id` | Detail, ubah nama/grup/override playlist/kebijakan, atau hapus layar. |
| `POST` | `/api/v1/screens/:id/pair` | Memasangkan kode 6-karakter atau `qr_token` perangkat ke layar tertentu. |
| `POST` | `/api/v1/screens/:id/unpair` | Mencabut token perangkat (`revoked_at`) dan memutus layar dari perangkat. |
| `POST` | `/api/v1/screens/:id/commands` | Mengirim perintah jarak jauh bertanda tangan ES256 (`cmd.reload`, `cmd.restart`, `cmd.screenshot`, `cmd.freeze`, `cmd.reset`, `cmd.migrate`). |
| `GET` | `/api/v1/screens/:id/screenshot` | Mengambil tangkapan layar (*live screenshot*) terakhir yang diunggah node. |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/v1/groups` & `/:id` | CRUD Kelompok Layar; perubahan playlist kelompok otomatis memicu pembaruan manifest seluruh layar anggota. |
| `POST` | `/api/v1/groups/:id/reload` | Mengirim sinyal `cmd.reload` serentak ke seluruh layar dalam satu kelompok. |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/v1/playlists` & `/:id` | CRUD Playlist beserta urutan item media dan durasi tayang (detik). |
| `GET` / `POST` / `DELETE` | `/api/v1/media`, `/upload`, `/:id` | Daftar, unggah multipart (maks 1 GB, hitung SHA-256), dan hapus media. |
| `GET` | `/api/v1/audit`, `/api/v1/proofofplay` | Mengambil catatan audit operasional dan riwayat Proof-of-Play. |
| `GET` | `/api/v1/config/fingerprint` | Menampilkan sidik jari SHA-256 Root CA internal server untuk provisioning node. |

#### C. Protokol Perangkat Node & Operasional
| Method | Endpoint | Autentikasi | Deskripsi |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/v1/player/register` | Publik (Validasi Zod) | Registrasi perangkat baru dengan `public_key` JWK ECDSA P-256 & `capabilities` → mengembalikan `device_id`, `pairing_code`, `qr_token`, `poll_token`. |
| `GET` | `/api/v1/player/pairing/:device_id` | `Authorization: Poll <poll_token>` | Long-poll ($\pm 25$ detik) menunggu Admin menyelesaikan pairing → mengembalikan `device_token` & `server_signing_keys[]`. |
| `GET` | `/api/v1/player/manifest` | Device Auth (§5.2) | Mengambil manifest ES256 layar dengan dukungan `ETag` / `If-None-Match` (`304 Not Modified`). |
| `GET` | `/api/v1/player/assets/:id` | Device Auth (§5.2) | Mengunduh aset media dengan dukungan `Range` (`206 Partial Content`) dan `ETag`. |
| `POST` | `/api/v1/player/status`, `/events`, `/uploads` | Device Auth (§5.2) | Pelaporan status tayang, antrean event offline (idempotent), dan unggahan screenshot/log. |
| `GET` | `/api/v1/player/check` | Device Auth (§5.2) | Pemeriksaan diagnostik konektivitas dan sinkronisasi waktu server. |
| `WS` | `/ws/player` | Signed `hello` ($\le 5$ dtk) | Saluran duplex real-time subprotokol `signage.v1`. |
| `GET` | `/healthz`, `/metrics`, `/updates/:platform/latest` | Internal / Publik | Health probe, metrik memori/uptime proses, dan umpan rilis pembaruan Tauri Updater. |

### 3.5 Desain Admin Web CMS (`apps/cms`)
* **Teknologi**: React 18 SPA + TypeScript + Vite bundler, dikompilasi ke `apps/cms/dist` dan disajikan langsung oleh Fastify pada rute `/` dan `/assets/*` (maupun oleh Caddy di Docker Compose).
* **Alur Autentikasi & Captcha**: Saat halaman dimuat, CMS memeriksa `/api/v1/auth/me`. Jika belum terotentikasi, CMS otomatis memanggil `/api/v1/auth/captcha` dengan penanganan status *loading*, *error retry interaktif*, dan auto-refresh saat percobaan login/registrasi gagal.
* **Fitur Operasional**: Dashboard status layar real-time, modal pairing 6-karakter, editor kelompok layar & playlist dengan durasi kustom, pengelola media library, pratinjau screenshot layar secara langsung, manajemen pengguna RBAC, profil pribadi, dan log audit.

---

## 4. Specification Design: `signage-node`

### 4.1 Arsitektur Berlapis (Hexagonal / Ports & Adapters)

Seluruh logika bisnis dan protokol komunikasi berada di **`@signage/player-core`**. Shell platform hanya mengimplementasikan 6 antarmuka adapter standar:

```mermaid
flowchart TB
    subgraph Shell["Platform Shell (Tauri 2 Desktop | Browser Kiosk/PWA | Android Kotlin)"]
        Adapters["6 Adapter: Net · KeyStore · Storage · Kiosk · Updater · DeviceInfo"]
        subgraph Core["@signage/player-core (TypeScript Universal)"]
            direction TB
            Conn["ConnectionManager (WS → SSE → Polling)"]
            Signer["SignerManager (ECDSA P-256 P1363 & ES256 Verify)"]
            Sync["SyncEngine (ETag, Range, SHA-256, Atomic Swap)"]
            Sched["Scheduler (@signage/engine RRULE)"]
            Rend["Renderer (HTML5 Video/Image/HDMI Audio)"]
            Cmd["CommandHandler (Signed cmd.*)"]
            Telem["TelemetryManager (Heartbeat 30s + 1000 Offline Queue)"]
            Lock["LockManager (PBKDF2 600k + Lockout 5m)"]
            Clock["ClockManager (Midpoint RTT Offset)"]
        end
    end

    Adapters <--> Core
    Adapters -->|"Outbound-Only HTTPS/WSS / HTTP/WS"| Server["signage-server"]
```

| Antarmuka Adapter | Desktop Shell (`apps/desktop` — Tauri 2 Rust) | Web / Native Kiosk Shell (`apps/web`) | Android Shell (`apps/android` — Kotlin) |
| :--- | :--- | :--- | :--- |
| **`NetAdapter`** | `rustls` (CA pinning) + `tokio` / Native Browser `fetch` & `WebSocket` | `window.fetch` + `window.WebSocket` | OkHttp + Custom `TrustManager` (SHA-256 pin) |
| **`KeyStoreAdapter`** | `keyring` OS Credential Store + crate `p256` | WebCrypto `ECDSA P-256` + fallback pure-JS **`@noble/curves`** (kebal HTTP non-secure context di IP LAN) | Android Keystore Hardware-Backed |
| **`StorageAdapter`** | `rusqlite` + filesystem lokal / IndexedDB | **IndexedDB (`SignageAssetsDB`)** untuk Blob media persisten + `localStorage` untuk metadata & konfigurasi | SQLite + Private Internal File Storage |
| **`Kiosk`** | **Platform Native Kiosk Launcher** (`main.rs`) otomatis menjalankan Chrome/Chromium/Edge `--kiosk --autoplay-policy=no-user-gesture-required` | Peluncuran peramban OS dengan flag `--kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required` | Default `HOME` Launcher + Screen Pinning + `WAKE_LOCK` |
| **`Updater`** | `tauri-plugin-updater` ← `/updates/{platform}/latest` | Reload bundel SPA | Managed APK Update dengan verifikasi tanda tangan |
| **`DeviceInfoAdapter`** | OS telemetry + `navigator` & `MediaCapabilities` | `navigator`, resolusi layar, dan deteksi codec H.264/HEVC | Android `DisplayMetrics` & `MediaCodecList` |

### 4.2 Spesifikasi Detail 9 Modul `@signage/player-core`

1. **`ClockManager` (`clock.ts`)**: Menghitung offset antara jam lokal node dan jam server menggunakan nilai `X-Server-Time` / `welcome.server_time` serta estimasi titik tengah RTT (*midpoint RTT*). Semua evaluasi jadwal dan penandatanganan `X-Ts` memakai waktu terkoreksi ini agar tahan terhadap *clock skew* perangkat.
2. **`SignerManager` (`signer.ts`)**: Membangun header autentikasi REST (`Authorization`, `X-Device-Id`, `X-Ts`, `X-Nonce`, `X-Sig` format IEEE P1363) dan memverifikasi tanda tangan ES256 atas manifes serta perintah jarak jauh menggunakan daftar `server_signing_keys` yang disimpan saat pairing/rotasi kunci.
3. **`ConnectionManager` (`connection.ts`)**: Mengelola mekanisme *transport fallback* berjenjang:
   * Prioritas 1: WebSocket `/ws/player` (subprotokol `signage.v1`, handshake `hello` bertanda tangan).
   * Prioritas 2: Setelah 3 kegagalan WS beruntun, turun ke SSE `/events` (+ HTTP POST untuk arah node→server).
   * Prioritas 3: Polling `GET /api/v1/player/manifest` tiap 30 detik.
   * Reconnect menggunakan *exponential backoff* (`1, 2, 4, ..., maks 60 detik` dengan jitter 20%) dan mencoba ulang WebSocket setiap 5 menit.
4. **`SyncEngine` (`sync.ts`)**:
   * Saat boot, langsung memuat `active_manifest` valid terakhir dari penyimpanan lokal agar tayangan langsung tampil meski jaringan mati.
   * Mengirim `If-None-Match` hanya jika seluruh aset pada manifes aktif terkonfirmasi tersimpan lengkap di cache lokal.
   * Memverifikasi tanda tangan ES256 manifes baru sebelum diproses; jika tidak valid → ditolak (`manifest_reject`) dan manifes lama tetap aktif.
   * Mengunduh aset yang belum ada secara paralel (maks 2 paralel sesuai `policy.download_parallel`) via HTTP `Range`, memvalidasi hash **SHA-256** setiap berkas, lalu melakukan **aktivasi atomik** hanya setelah seluruh aset lengkap.
   * Menjalankan *garbage collection* aset tak terpakai setelah masa tenggang 24 jam.
5. **`Scheduler` (`scheduler.ts`)**: Menggunakan `@signage/engine` untuk mengevaluasi pohon item playlist, prioritas, zona waktu layar, serta aturan jadwal berulang RRULE secara lokal tanpa bergantung pada server.
6. **`Renderer` (`renderer.ts`)**: Mengelola elemen `<video>` dan `<img>` HTML5 menggunakan Object URL dari cache lokal IndexedDB/filesystem, memastikan audio HDMI aktif sesuai `policy.volume`, transisi mulus tanpa jeda, serta hanya 1 decoder video dan 1 sumber audio aktif bersamaan.
7. **`CommandHandler` (`command.ts`)**: Mengeksekusi perintah remote (`cmd.reload`, `cmd.restart`, `cmd.screenshot`, `cmd.freeze`, `cmd.reset`, `cmd.migrate`) **hanya apabila tanda tangan ES256 server valid**, lalu mengirim `ack` dan hasil eksekusi (termasuk capture canvas untuk screenshot).
8. **`TelemetryManager` (`telemetry.ts`)**: Mengirim `heartbeat` periodik tiap 30 detik ($\pm 10\%$ jitter) berisi status tayang, versi manifest, memori, uptime, dan `now_playing`. Event yang gagal terkirim saat offline ditampung pada antrean persisten **FIFO berkapasitas 1000 entri** dengan `Idempotency-Key` dan dikirim ulang saat koneksi pulih.
9. **`LockManager` (`lock.ts`)**: Melindungi akses pengaturan layar (`Ctrl + S`) dengan verifikasi PIN teknisi minimal 6 digit berbasis **PBKDF2-SHA256 (600.000 iterasi via `@noble/hashes`)**. Lima kegagalan beruntun memicu penguncian 5 menit dengan backoff eksponensial dan mencatat event `pin_fail`.

### 4.3 Mesin Status Perangkat (`NodeState`)

```mermaid
stateDiagram-v2
    [*] --> SETUP : Boot pertama / belum terkonfigurasi
    SETUP --> REGISTERED : POST /api/v1/player/register (Kode Pairing 6-karakter)
    REGISTERED --> PAIRED : Admin Pair di CMS + Long-poll terima device_token & keys
    PAIRED --> SYNCING : Tarik manifest ES256 + unduh aset SHA-256
    SYNCING --> PLAYING : Aktivasi atomik berhasil (seluruh aset valid)

    PLAYING --> OFFLINE : Koneksi server terputus (tetap tayang dari cache lokal)
    OFFLINE --> PLAYING : Koneksi pulih (WS/SSE reconnect + flush antrean event)

    PLAYING --> LOCKED : Teknisi tekan Ctrl+S (Overlay verifikasi PIN PBKDF2)
    LOCKED --> PLAYING : PIN valid / batal keluar

    PLAYING --> FROZEN : Terima cmd.freeze bertanda tangan valid
    FROZEN --> PLAYING : Terima cmd.reload / unfreeze

    PLAYING --> EMERGENCY : Konten prioritas darurat aktif
    EMERGENCY --> PLAYING : Jadwal darurat berakhir

    PLAYING --> SETUP : Terima cmd.reset valid atau device revoked/unpaired
    OFFLINE --> SETUP : Reset lokal via PIN teknisi
```

### 4.4 Strategi Akselerasi Video & Platform Native Kiosk Launcher
Pada sistem operasi Linux dengan WebView WebKit2GTK bawaan Tauri, pemutaran video resolusi tinggi dapat mengalami *software decoding lag* dan kendala driver GPU (seperti warning PCI driver/WebVTT encoder). Oleh karena itu, shell desktop [apps/desktop/src-tauri/src/main.rs](../signage-node/apps/desktop/src-tauri/src/main.rs) menerapkan arsitektur **Platform Native Kiosk Launcher**:
* Saat dijalankan (`pnpm tauri dev` atau `pnpm start:desktop`), Tauri menyiapkan server web player lokal di port `5174` dan secara otomatis meluncurkan peramban native sistem operasi dalam mode layar penuh Kiosk (`--kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required`):
  * **Linux**: memprioritaskan `google-chrome` → `google-chrome-stable` → `chromium-browser` → `chromium` → `firefox` → `xdg-open`.
  * **Windows**: memprioritaskan `msedge.exe` → `chrome.exe` → `cmd /C start`.
  * **macOS**: memprioritaskan `Google Chrome.app` → `open`.
* Untuk display node produksi hemat sumber daya (misal Mini PC RAM 2 GB / Raspberry Pi), mode **Zero-Rust Native Kiosk** (`pnpm start` + peluncuran peramban Kiosk via autostart OS) dapat dijalankan langsung tanpa memasang compiler Rust/Cargo sama sekali.

---

## 5. Kontrak Protokol Komunikasi Server ↔ Node

Kontrak tunggal dijaga identik di kedua paket `@signage/protocol` (`signage-server/packages/protocol` dan `signage-node/packages/protocol`).

### 5.1 Konstanta Protokol Bersama
| Parameter | Konstanta | Nilai Baku |
| :--- | :--- | :--- |
| Subprotokol WebSocket | `WS_SUBPROTOCOL` | `signage.v1` |
| Interval Heartbeat | `HEARTBEAT_INTERVAL_SECONDS` | `30` detik ($\pm 10\%$ jitter) |
| Ambang Offline Server | `OFFLINE_THRESHOLD_SECONDS` | `90` detik (3 kali interval heartbeat) |
| Interval Ping WebSocket | `WS_PING_INTERVAL_SECONDS` | `25` detik |
| Batas Handshake `hello` | `HELLO_TIMEOUT_SECONDS` | `5` detik |
| Toleransi Waktu Request (`X-Ts`) | `CLOCK_TOLERANCE_SECONDS` | $\pm 300$ detik ($\pm 5$ menit) |
| Unduhan Aset Paralel | `DOWNLOAD_PARALLEL_DEFAULT` | `2` stream paralel |
| Retensi Sampah Aset (GC) | `ASSET_GC_GRACE_PERIOD_HOURS` | `24` jam |
| Kapasitas Antrean Event Offline | `OFFLINE_EVENT_QUEUE_MAX` | `1000` entri (FIFO) |
| Iterasi PIN Verifier | `PIN_PBKDF2_ITERATIONS` | `600000` iterasi (PBKDF2-SHA256) |

### 5.2 Spesifikasi Kriptografi
1. **Penandatanganan REST Perangkat (`X-Sig`)**:
   $$\text{StringToSign} = \text{METHOD} + \text{"\textbackslash n"} + \text{PATH} + \text{"\textbackslash n"} + \text{X-Ts} + \text{"\textbackslash n"} + \text{X-Nonce} + \text{"\textbackslash n"} + \text{hex}(\text{SHA256}(\text{body}))$$
   $$\text{X-Sig} = \text{base64url}(\text{ECDSA\_P256\_SHA256}_{\text{IEEE-P1363}}(\text{privKey}_{\text{device}}, \text{StringToSign}))$$
2. **Penandatanganan Manifest & Perintah Server (`sig`)**:
   * Objek JSON tanpa field `sig` diserialisasi secara deterministik menggunakan algoritma **RFC 8785 (JCS)**.
   * Ditandatangani menggunakan kunci privat server (`KeyService`) dengan algoritma **ES256** (format P1363 base64url) dan menyertakan `kid` untuk mendukung rotasi kunci tanpa downtime.

### 5.3 Diagram Sekuens Alur Kunci

#### A. Alur Registrasi & Pairing Perangkat
```mermaid
sequenceDiagram
    autonumber
    participant Tech as Teknisi (Layar Display)
    participant Node as signage-node
    participant Server as signage-server
    participant Admin as Admin (Web CMS)

    Tech->>Node: Input Server URL, Nama Layar, PIN 6-digit
    Node->>Node: Generate ECDSA P-256 KeyPair + PBKDF2 PIN Verifier
    Node->>Server: POST /api/v1/player/register {public_key, capabilities, pin_verifier}
    Server-->>Node: 201 {device_id, pairing_code (6-char), qr_token, poll_token}
    Node->>Tech: Tampilkan Kode Pairing (misal: K7X99P)

    loop Long-Poll (tiap ±25 detik)
        Node->>Server: GET /api/v1/player/pairing/{device_id} (Authorization: Poll)
    end

    Admin->>Server: POST /api/v1/screens/{id}/pair {code: "K7X99P"}
    Server->>Server: Buat device_token + kaitkan device_id ke screen_id
    Server-->>Admin: 200 OK (Layar Terpasang)
    Server-->>Node: 200 {device_token, server_signing_keys[]}
    Node->>Node: Simpan token & public key server ke KeyStore/Storage
```

#### B. Alur Publikasi Konten & Sinkronisasi Atomik
```mermaid
sequenceDiagram
    autonumber
    participant Admin as Admin (Web CMS)
    participant Server as signage-server
    participant Node as signage-node
    participant Cache as Local Storage (IndexedDB / FS)

    Admin->>Server: Unggah Video / Perbarui Playlist Kelompok
    Server->>Server: Kompilasi Manifest + RFC 8785 + Tanda Tangan ES256
    Server->>Node: WS {t: "manifest.changed", p: {version}}
    Node->>Server: GET /api/v1/player/manifest (X-Sig, If-None-Match)
    Server-->>Node: 200 Manifest JSON + ETag
    Node->>Node: Verifikasi tanda tangan ES256 server

    loop Maks 2 Unduhan Paralel (hanya aset baru)
        Node->>Server: GET /api/v1/player/assets/{id} (X-Sig, Range)
        Server-->>Node: 206 Partial Content / 200 OK
        Node->>Node: Validasi SHA-256 Aset
        Node->>Cache: Simpan Blob Aset (<sha256>)
    end

    Node->>Cache: Simpan active_manifest secara atomik
    Node->>Node: Renderer langsung memutar playlist baru dari cache lokal
```

---

## 6. Bill of Materials (BOM) Dependensi & Blueprint Fresh Installation

### 6.1 Prasyarat Runtime & Hardware

| Lingkungan | Prasyarat Minimum | Prasyarat Rekomendasi (Production) |
| :--- | :--- | :--- |
| **Runtime Wajib (Server & Node)** | Node.js `>= 20.0.0` (LTS 20/22), `pnpm >= 9.0.0`, Git | Node.js `22.x LTS`, `pnpm 10/12`, PM2 / Docker Compose |
| **Hardware `signage-server`** | Dual-Core 2.0 GHz, RAM 4 GB, SSD 32 GB, LAN 100 Mbps | Quad-Core 2.5 GHz+, RAM 8–16 GB, NVMe SSD 128–512 GB, 1 Gbps Ethernet + UPS |
| **Hardware `signage-node`** | Mini PC / RPi 4 (4GB) 64-bit, GPU H.264 decode, RAM 2 GB, Storage 16 GB, HDMI | Intel NUC / Mini PC / RPi 5 (4–8GB), GPU H.264+HEVC decode, RAM 4 GB, SSD 32–128 GB, 1 Gbps LAN |
| **Peramban Kiosk Node** | Chromium / Google Chrome / Microsoft Edge v115+ | Google Chrome / Microsoft Edge stabil dengan hardware GPU acceleration aktif |

### 6.2 Daftar Dependensi Lengkap `signage-server`

Seluruh paket di bawah ini **dideklarasikan secara eksak** pada `package.json` masing-masing workspace dan diunduh otomatis melalui `pnpm install`:

| Workspace | Jenis | Paket | Versi | Fungsi |
| :--- | :--- | :--- | :--- | :--- |
| Root (`signage-server`) | Dev | `@types/node`, `typescript`, `vitest` | `^22.13.4`, `^5.7.3`, `^2.1.8` | Kompilator TypeScript & runner uji otomatis (37 tes) |
| `@signage/protocol` | Runtime | `@noble/hashes`, `zod` | `^2.4.0`, `^3.24.2` | Hashing SHA-256/PBKDF2 universal & validasi skema kontrak |
| `@signage/engine` | Runtime | `@signage/protocol` | `workspace:*` | Mesin resolusi jadwal RRULE & playlist |
| `@signage/server` | Runtime | `fastify` | `^4.28.1` | Core HTTP/REST server |
| `@signage/server` | Runtime | `@fastify/websocket`, `ws` | `^10.0.1`, `^8.18.0` | Server WebSocket duplex subprotokol `signage.v1` |
| `@signage/server` | Runtime | `@fastify/cookie` | `^9.4.0` | Cookie sesi terenkripsi (`HttpOnly`) |
| `@signage/server` | Runtime | `@fastify/cors` | `^9.0.1` | Kontrol origin CORS untuk CMS & player |
| `@signage/server` | Runtime | `@fastify/multipart` | `^8.3.0` | Upload berkas video/gambar multipart hingga 1 GB |
| `@signage/server` | Runtime | `pg` | `^8.13.3` | Driver PostgreSQL 16 untuk mode HA/Docker |
| `@signage/server` | Runtime | `zod` | `^3.24.2` | Validasi config `.env` & payload request |
| `@signage/server` | Workspace | `@signage/protocol`, `@signage/engine` | `workspace:*` | Modul kontrak & engine bersama |
| `@signage/cms` | Runtime | `react`, `react-dom` | `^18.3.1` | Antarmuka SPA Admin Web CMS |
| `@signage/cms` | Dev/Build | `vite`, `@vitejs/plugin-react`, `typescript`, `@types/react`, `@types/react-dom` | `^5.4.14`, `^4.3.4`, `^5.7.3`, `^18.3.18`, `^18.3.5` | Bundler produksi SPA (`apps/cms/dist`) |

### 6.3 Daftar Dependensi Lengkap `signage-node`

#### A. Dependensi JavaScript / TypeScript (`pnpm install`)
| Workspace | Jenis | Paket | Versi | Fungsi |
| :--- | :--- | :--- | :--- | :--- |
| Root (`signage-node`) | Dev | `@types/node`, `typescript`, `vitest` | `^22.13.4`, `^5.7.3`, `^2.1.8` | Kompilator TypeScript & runner uji otomatis (17 tes) |
| `@signage/protocol` | Runtime | `@noble/hashes`, `zod` | `^2.4.0`, `^3.24.2` | Hashing SHA-256, PBKDF2, & validasi skema |
| `@signage/engine` | Runtime | `@signage/protocol` | `workspace:*` | Evaluator RRULE lokal pada node |
| `@signage/player-core` | Runtime | `@noble/hashes`, `ws`, `@signage/protocol`, `@signage/engine` | `^2.4.0`, `^8.18.0`, `workspace:*` | Inti Player Core, koneksi, sync, scheduler, telemetry, lock |
| `@signage/web` | Runtime | `@noble/curves`, `@signage/player-core`, `@signage/protocol` | `^2.4.0`, `workspace:*` | Implementasi pure-JS ECDSA NIST P-256 + Web Player UI |
| `@signage/web` | Dev/Build | `vite`, `typescript` | `^5.4.14`, `^5.7.3` | Server & bundler UI Web Player |
| `@signage/desktop` | Runtime/Dev | `@tauri-apps/api`, `@tauri-apps/cli`, `vite`, `typescript` | `^2.12.5`, `^2.12.6`, `^5.4.14`, `^5.7.3` | Integrasi CLI & API Tauri 2 Desktop Shell |
| `@signage/server-sim` | Runtime | `fastify`, `@fastify/websocket`, `@fastify/cors`, `@signage/protocol` | `^4.28.1`, `^10.0.1`, `^9.0.1`, `workspace:*` | Simulator mock server untuk pengujian node mandiri |

#### B. Dependensi Rust Crates (`apps/desktop/src-tauri/Cargo.toml` — Khusus Mode Tauri Desktop)
| Crate | Versi | Fitur | Fungsi |
| :--- | :--- | :--- | :--- |
| `tauri`, `tauri-build` | `2.1` | default | Framework shell desktop & build script |
| `tauri-plugin-updater` | `2` | default | Pembaruan otomatis aplikasi bertanda tangan |
| `serde`, `serde_json` | `1.0` | `derive` | Serialisasi IPC & konfigurasi JSON |
| `tokio` | `1.38` | `full` | Runtime asynchronous Rust |
| `rustls` | `0.23` | `ring` | Transport TLS dengan verifikasi pinning CA kustom |
| `p256` | `0.13` | `ecdsa` | Kriptografi ECDSA NIST P-256 native |
| `sha2`, `pbkdf2` | `0.10`, `0.12` | default | Verifikasi hash aset & PIN teknisi |
| `rusqlite` | `0.31` | `bundled` | Database SQLite lokal tertanam |
| `keyring` | `2.3` | default | Penyimpanan kunci aman pada keystore OS |

#### C. Dependensi Sistem Operasi Native (Khusus Mode Tauri Desktop)
* **Ubuntu / Debian / Raspberry Pi OS 64-bit**: `build-essential`, `curl`, `wget`, `file`, `libssl-dev`, `libgtk-3-dev`, `libwebkit2gtk-4.1-dev` (atau `4.0`), `libayatana-appindicator3-dev`, `librsvg2-dev`, serta Rust & Cargo ($\ge 1.75.0$ via `rustup`).
* **Fedora / RHEL / Rocky**: Grup `"C Development Tools and Libraries"`, `webkit2gtk4.1-devel`, `gtk3-devel`, `libayatana-appindicator-devel`, `librsvg2-devel`, `openssl-devel`, serta Rust & Cargo.
* **Windows**: Visual Studio C++ Build Tools (*Desktop development with C++*), WebView2 Runtime (bawaan Windows 10/11), serta Rust & Cargo (`win.rustup.rs`).
* **macOS**: Xcode Command Line Tools (`xcode-select --install`), serta Rust & Cargo.
* *(Otomatisasi tersedia melalui skrip [signage-node/install-tauri-prereqs.sh](../signage-node/install-tauri-prereqs.sh)).*

### 6.4 Matriks Siklus Hidup Berkas & Kesiapan Fresh Installation

Tabel berikut menjamin **tidak ada file yang hilang (*missing file*)** saat instalasi dari awal (*fresh `git clone`*):

| Kategori Berkas | Contoh Path | Status di Git | Cara Penyediaan di Mesin Fresh Install |
| :--- | :--- | :--- | :--- |
| **Kode Sumber & Konfigurasi Proyek** | `src/`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `Cargo.toml`, `Cargo.lock`, `tauri.conf.json`, `build.rs` | **Tracked** | Langsung tersedia via `git clone` |
| **Aset Ikon Desktop Tauri** | `signage-node/apps/desktop/src-tauri/icons/*` | **Tracked** | Langsung tersedia via `git clone` |
| **Template Environment** | `signage-server/.env.example`, `signage-server/deploy/.env.example` | **Tracked** | Disalin otomatis via `pnpm setup` atau `cp .env.example .env` |
| **Struktur Direktori Data Kosong** | `signage-server/data/.gitkeep`, `signage-server/data/media/.gitkeep` | **Tracked** | Langsung tersedia via `git clone`; direktori juga otomatis dibuat oleh `mkdirSync(..., { recursive: true })` |
| **Pustaka Node.js & Rust** | `**/node_modules/`, `**/target/` | **Gitignored** | Dipulihkan otomatis via `pnpm install` (dan `cargo build` saat build Tauri) |
| **Artefak Kompilasi Produksi** | `**/dist/`, `**/*.tsbuildinfo`, `apps/cms/dist/`, `apps/web/dist/` | **Gitignored** | Dibangun bersih via `pnpm build` (dengan flag `tsc -b --force`) |
| **Rahasia & Kunci Runtime** | `signage-server/.env`, `signage-server/data/signing-key.json` | **Gitignored** | `.env` disalin dari `.env.example`; `signing-key.json` di-generate & disimpan otomatis (`0600`) pada boot pertama server |
| **Database & Media Konten Dinamis** | `signage-server/data/db.json`, `signage-server/data/media/*.mp4` | **Gitignored** | `db.json` terinisialisasi otomatis pada boot pertama lengkap dengan akun `admin`, grup default, dan layar default; video/gambar diunggah operator via CMS |

### 6.5 Prosedur Fresh Installation End-to-End

> [!IMPORTANT]
> Karena kedua proyek menggunakan arsitektur monorepo dengan protokol `workspace:*`, pastikan **`pnpm`** ($\ge 9.0.0$) telah aktif pada mesin baru (`corepack enable` atau `npm install -g pnpm`).

#### Langkah 1 — Kloning Repositori & Aktivasi `pnpm`
```bash
git clone https://github.com/gdebig/DigitalSignage.git
cd DigitalSignage
# Aktifkan pnpm (bawaan Node.js 20/22 LTS)
corepack enable || npm install -g pnpm
```

#### Langkah 2 — Fresh Install `signage-server` (Bare-Metal / PM2)
```bash
cd signage-server
pnpm install --frozen-lockfile
pnpm setup                # Menyalin .env.example -> .env (ubah COOKIE_SECRET & password admin!)
pnpm build                # Kompilasi protocol, engine, server (index.js + worker.js), dan CMS SPA
pnpm test                 # (Opsional) Verifikasi 37/37 pengujian lulus
pnpm start                # Atau jalankan via PM2: pm2 start apps/server/dist/index.js --name signage-server
```
*(Alternatif Docker Compose: masuk ke `signage-server/deploy/`, jalankan `cp .env.example .env`, lalu `docker compose up -d --build` — `Dockerfile` kini otomatis mengompilasi backend, worker, dan CMS SPA sekaligus).*

#### Langkah 3 — Fresh Install `signage-node`
* **Mode A — Zero-Rust Native Kiosk (Rekomendasi Display Node Produksi)**:
  ```bash
  cd signage-node
  pnpm install --frozen-lockfile
  pnpm build
  pnpm start              # Aktif di http://localhost:5174
  # Buka browser kiosk layar penuh:
  google-chrome --kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required http://localhost:5174/
  ```
* **Mode B — Desktop Shell Tauri 2**:
  ```bash
  cd signage-node
  ./install-tauri-prereqs.sh
  source "$HOME/.cargo/env"
  pnpm install --frozen-lockfile
  pnpm build
  pnpm start:desktop      # Atau: cd apps/desktop && pnpm tauri dev
  ```

---

## 7. Persyaratan Non-Fungsional, Operasional & Verifikasi Pengujian

### 7.1 Persyaratan Non-Fungsional (NFR)
| Dimensi | Target Spesifikasi | Implementasi pada Sistem |
| :--- | :--- | :--- |
| **Ketersediaan & Offline Resilience** | Layar tetap menayangkan konten $\ge 72$ jam tanpa koneksi server/LAN | Aktivasi manifes atomik + cache media persisten IndexedDB/FS + evaluasi RRULE lokal + antrean telemetri 1000 entri |
| **Performa Video** | 1080p/4K @ 60 FPS tanpa *stuttering* dengan audio HDMI aktif | Native Platform Kiosk Launcher (Chrome/Chromium/Edge hardware video decode) + flag `--autoplay-policy=no-user-gesture-required` |
| **Keamanan Kriptografi** | Zero-trust pada lalu lintas LAN, anti-replay, anti-tamper | ECDSA P-256 (P1363), Nonce sekali pakai, toleransi $\pm 5$ mnt, RFC 8785 + ES256 signed manifest & commands, scrypt + TOTP + Captcha SVG, PBKDF2 600k iterasi untuk PIN |
| **Observability** | Pemantauan kesehatan server & status layar real-time | Endpoint `/healthz` & `/metrics`, deteksi layar offline otomatis ($> 90$ dtk), log audit & Proof-of-Play, live screenshot layar |
| **Maintainability & Build Hygiene** | Build deterministik tanpa artefak usang (*stale cache*) | Seluruh paket TypeScript menggunakan `tsc -b --force`; `dist/`, `node_modules/`, `target/`, dan data runtime dikecualikan dari Git |

### 7.2 Matriks Verifikasi Pengujian Otomatis
Sistem diverifikasi menggunakan `vitest` di kedua repositori:
1. **`signage-server` (`pnpm test` — 3 Test Suites, 37 Tests)**:
   * `packages/protocol/test/contract.test.ts` (7 tes): Kanonikalisasi RFC 8785, penandatanganan & verifikasi ES256/P1363, konversi DER↔P1363, validasi Zod.
   * `packages/engine/test/engine.test.ts` (4 tes): Resolusi jadwal RRULE, prioritas item, jendela waktu aktif.
   * `apps/server/test/server.test.ts` (26 tes): Ops (`/healthz`, `/metrics`), Admin Auth & RBAC, Captcha SVG anti-bot & validasi ketat, Registrasi & Pairing Node, Signed REST (`/api/v1/player/*`, anti-replay 409, clock skew 401), Streaming Aset HTTP 206 Range, dan CRUD Manajemen Pengguna.
2. **`signage-node` (`pnpm test` — 4 Test Suites, 17 Tests)**:
   * `packages/protocol/test/contract.test.ts` (7 tes): Paritas penuh kontrak protokol dengan sisi server.
   * `packages/engine/test/engine.test.ts` (4 tes): Paritas evaluasi jadwal RRULE lokal.
   * `packages/player-core/test/player-core.test.ts` (5 tes): `ClockManager`, `LockManager` (verifikasi PBKDF2 600k & lockout setelah 5 gagal), `SyncEngine` (verifikasi tanda tangan ES256 & penolakan manifes palsu).
   * `test/cross-repo.test.ts` (1 tes): Integrasi lintas-repo end-to-end antara `signage-server` dan `signage-node`.
