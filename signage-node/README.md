# signage-node — Aplikasi Layar Digital Signage (Player Core & Shells)

Dokumen ini merangkum tujuan, struktur berkas, persyaratan sistem/lingkungan, konfigurasi, dan panduan menjalankan aplikasi `signage-node`.

---

## 1. Tujuan Aplikasi
`signage-node` adalah aplikasi klien layar (*player display*) digital signage yang dirancang untuk beroperasi secara mandiri dan *offline-first*. Aplikasi ini berjalan pada monitor 46" 16:9 (sebagian 4K) di lingkungan Windows, Ubuntu Linux, Android, serta peramban web/PWA cadangan.

### Fitur Utama:
* **Offline-First & Otonom**: Tayangan konten tidak bergantung pada ketersediaan koneksi jaringan. Jika server mati atau jaringan terputus hingga 72 jam, tayangan tetap berjalan mulus dari cache lokal tanpa layar kosong.
* **Koneksi Outbound-Only**: Node hanya membuka koneksi keluar ke server port 443 (tanpa listener terbuka pada node).
* **TLS Pinning Root CA**: Memverifikasi sertifikat server hanya berdasarkan sidik jari SHA-256 (`ca_fingerprint`) yang didaftarkan saat setup, mengabaikan trust store bawaan OS.
* **Sinkronisasi Manifest Atomik**: Menarik manifest bertanda tangan ES256, memverifikasi tanda tangan server, melakukan diff aset, mengunduh aset via Range HTTP paralel (maks 2), memvalidasi hash SHA-256, dan hanya mengaktifkan manifest baru setelah seluruh aset lengkap.
* **Dukungan Berbagai Format Media**: Penayangan gambar, video (H.264 dasar, HEVC bila didukung), audio wajib melalui HDMI dengan kontrol volume (`policy.volume`), streaming HLS, konten web/snapshot, animasi, dan widget.
* **Perintah Server Bertanda Tangan (`cmd.*`)**: Menjalankan perintah remote (`reload`, `restart`, `screenshot`, `freeze`, `reset`, `migrate`) hanya jika tanda tangan ES256 server valid.
* **Penguncian Layar & PIN Verifier**: Setup layar teknisi menggunakan keyboard fisik USB, overlay penguncian PIN dengan algoritma verifikasi PBKDF2-SHA256 (600.000 iterasi). Lima kali kesalahan input PIN memicu penguncian layar selama 5 menit beserta backoff eksponensial.
* **Telemetri & Antrean Offline**: Pengiriman heartbeat 30 detik ($\pm 10\%$ jitter) dan antrean event offline berkapasitas 1000 item (FIFO) dengan dukungan `Idempotency-Key`.
* **Arsitektur Shell Berlapis**: Logika tayang dan sinkronisasi berada pada **`Player Core` (TypeScript)**, dibungkus oleh shell platform tipis: **Tauri 2 (Rust)** untuk Windows/Linux desktop, **Kotlin WebView** untuk Android (HOME launcher + screen pinning), dan **Web Player/PWA** sebagai cadangan.

---

## 2. Struktur Direktori dan Berkas
```
signage-node/
├── packages/
│   ├── player-core/                 # Logika Utama Node (TypeScript Universal)
│   │   ├── src/
│   │   │   ├── adapters.ts          # Antarmuka adapter (Net, KeyStore, Storage, DeviceInfo)
│   │   │   ├── clock.ts             # Sinkronisasi jam server dengan estimasi midpoint RTT
│   │   │   ├── signer.ts            # Penandatanganan REST P1363 & verifikasi signature ES256
│   │   │   ├── connection.ts        # Reconnection manager (WS -> SSE -> Polling 30s)
│   │   │   ├── sync.ts              # ETag manifest fetch, Range asset download, SHA-256 check
│   │   │   ├── scheduler.ts         # Integrasi jadwal RRULE engine, rotasi playlist
│   │   │   ├── renderer.ts          # Renderer HTML5 (video HDMI audio, image, iframe web)
│   │   │   ├── command.ts           # Handler perintah bertanda tangan cmd.*
│   │   │   ├── lock.ts              # Manajemen PIN teknisi PBKDF2 & lockout 5-menit
│   │   │   ├── telemetry.ts         # Loop heartbeat & antrean event offline 1000 entri
│   │   │   ├── player.ts            # Koordinator PlayerCore
│   │   │   └── index.ts             # Export modul
│   │   ├── test/                    # Uji unit & integrasi PlayerCore
│   │   ├── package.json
│   │   └── tsconfig.json
│   ├── protocol/                    # Tipe kontrak, skema pesan, kriptografi P1363 (shared)
│   └── engine/                      # Evaluasi jadwal RRULE dan playlist (shared)
├── apps/
│   ├── desktop/                     # Desktop Shell Tauri 2 (Windows / Ubuntu Linux)
│   │   ├── src-tauri/
│   │   │   ├── src/main.rs          # Implementasi Rust: TLS pinning, keystore, kiosk
│   │   │   ├── Cargo.toml           # Dependensi Rust: tauri 2, rustls, rusqlite, p256
│   │   │   └── tauri.conf.json      # Konfigurasi fullscreen, security CSP, updater
│   │   ├── package.json
│   │   └── tsconfig.json
│   ├── android/                     # Android Shell (Kotlin + WebView)
│   │   ├── app/src/main/
│   │   │   ├── AndroidManifest.xml  # HOME default launcher, screen pinning, WAKE_LOCK
│   │   │   └── java/org/signage/node/MainActivity.kt # WebView autoplay tanpa user gesture
│   │   └── build.gradle.kts
│   └── web/                         # Web Player / PWA Cadangan
│       ├── src/
│       │   ├── adapters/web.ts      # WebCrypto, IndexedDB, navigator device info
│       │   └── main.ts              # Alur setup & penayangan konten di browser
│       ├── index.html
│       ├── vite.config.ts
│       ├── package.json
│       └── tsconfig.json
├── tools/
│   └── server-sim/                  # Mock Server untuk Pengujian Node
│       ├── src/index.ts             # Server simulasi dengan mode normal, bad_signature, clock_skew, block_ws
│       ├── package.json
│       └── tsconfig.json
├── test/
│   └── cross-repo.test.ts           # Uji integrasi end-to-end lintas repo (Server <-> Node)
├── docs/                            # Panduan arsitektur, PRD, pengujian node
├── package.json                     # Root pnpm monorepo
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## 3. Persyaratan Sistem & Dependensi

### Persyaratan Lingkungan (Environment):
* **Node.js**: Versi **22 LTS** (`>= 22.0.0`).
* **Package Manager**: **pnpm** versi **10 / 11 / 12**.
* **Rust**: Versi `>= 1.75` (hanya diperlukan jika mengompilasi shell desktop Tauri di Windows/Linux).
* **Android SDK**: Android Studio & SDK API Level 29+ (hanya jika mengompilasi APK Android).
* **Perangkat Layar**: Monitor 46" 16:9, audio via HDMI, keyboard fisik sementara untuk memasukkan PIN/Setup.

### Dependensi Pustaka:
* **Core**: `@signage/protocol`, `@signage/engine`, `ws`.
* **Testing**: `vitest`, `typescript`.
* **Web Shell**: `vite`.
* **Desktop Shell (Rust)**: `tauri 2.0`, `rustls 0.23`, `rusqlite 0.31`, `p256 0.13`, `keyring 2.3`.

---

## 4. Konfigurasi Aplikasi (Player Config)

Pada boot pertama (layar Setup), teknisi memasukkan parameter provisioning berikut:

| Parameter | Keterangan | Contoh Nilai |
|---|---|---|
| `server_url` | Alamat IP atau URL server signage | `https://192.168.1.100` |
| `ca_fingerprint` | Sidik jari SHA-256 Root CA internal server | `e3b0c44298fc1c149afbf4c...` |
| `node_name` | Nama pengenal layar | `Lobby-Layar-01` |
| `exit_pin` | PIN teknisi untuk keluar/setup (min. 6 digit) | `882910` |

Setelah berhasil melakukan registrasi dan pairing dengan CMS, konfigurasi tersimpan aman di penyimpanan lokal node (keystore sistem operasi / storage terenkripsi).

---

## 5. Panduan Menjalankan & Menghentikan Aplikasi

### A. Menjalankan Web Player / PWA (Browser Shell)
Cocok untuk pengujian cepat, layar display sementara, atau verifikasi tayangan:

1. **Instal dependensi dan kompilasi**:
   ```bash
   cd signage-node
   pnpm install
   pnpm build
   ```

2. **Memulai Web Player**:
   ```bash
   # Menggunakan npm script
   pnpm start

   # Atau menggunakan skrip cepat
   ./start.sh
   ```
   *Buka `http://localhost:5174` di peramban (Chrome / Edge / Firefox).*

3. **Menghentikan Web Player**:
   * **Jika berjalan di terminal**: Tekan `Ctrl + C`.
   * **Jika berjalan di latar belakang**:
     ```bash
     pnpm stop
     # Atau: ./stop.sh
     ```

---

### B. Menjalankan Server Simulator (Pengujian Mandiri Node)
Jika server asli belum dinyalakan, gunakan simulator bawaan untuk pengujian:

1. **Memulai Simulator**:
   ```bash
   pnpm start:sim
   ```
   *Simulator akan berjalan di `http://localhost:4000`.*

2. **Menghentikan Simulator**:
   * Tekan `Ctrl + C` (graceful shutdown), atau jalankan:
     ```bash
     pnpm stop:sim
     ```

---

### C. Menjalankan & Menghentikan Shell Desktop Tauri (Kiosk Windows / Ubuntu)

1. **Memulai Desktop Shell (Mode Pengembangan)**:
   ```bash
   cd apps/desktop
   pnpm tauri dev
   ```

2. **Menghentikan Kiosk Desktop Shell**:
   * **Saat pengembangan**: Tekan `Ctrl + C` pada terminal atau tutup jendela aplikasi.
   * **Saat operasional Kiosk**:
     1. Colokkan keyboard fisik teknisi ke port USB node.
     2. Tekan tombol `Esc` atau `Ctrl + Shift + Q` untuk membuka overlay PIN teknisi.
     3. Ketik PIN keluar (default: `123456` atau PIN yang didaftarkan saat setup) untuk keluar ke sistem operasi.

---

### D. Menghentikan Semua Proses Node Sekaligus
Gunakan skrip terpusat untuk mematikan semua layanan player, dev server, dan simulator:
```bash
./stop.sh
```
