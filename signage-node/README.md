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
* **Node.js**: Versi **20.x LTS** atau **22.x LTS** (`>= 20.0.0`).
* **Package Manager**: **npm** (bawaan Node.js) atau **pnpm** (versi 9/10/12).
* **Perangkat Layar**: Monitor display 16:9 (1080p Full HD atau 4K), audio via HDMI, keyboard fisik sementara untuk memasukkan PIN/Setup.
* **Peramban Kiosk**: Google Chrome, Chromium, Firefox, atau Microsoft Edge versi stabil.

### Rincian Pustaka Dependensi (Libraries):
* **Kriptografi Universal (Non-Secure Context Tolerant)**:
  * `@noble/curves` (^2.4.0): Implementasi pure JavaScript untuk kurva eliptik NIST P-256 (secp256r1). Menghasilkan penandatanganan REST P1363 dan verifikasi kunci tanpa ketergantungan pada WebCrypto context.
  * `@noble/hashes` (^2.4.0): Implementasi pure JavaScript untuk SHA-256 dan penurunan PIN PBKDF2 (600.000 iterasi).
* **Core & Player Engine**:
  * `@signage/protocol` & `@signage/engine`: Kontrak protokol dan evaluasi jadwal RRULE.
* **Penyimpanan Lokal (Offline Cache)**:
  * IndexedDB W3C (`SignageAssetsDB`): Penyimpanan aset video/gambar secara permanen ke hard drive/flash storage lokal dalam format Blob.
* **Tooling & Bundler**:
  * `vite` (^5.4.14), `typescript` (^5.7.3), `vitest` (^2.1.8).

---

## 4. Panduan Instalasi Dependensi Berdasarkan Platform OS

### A. Linux (Ubuntu, Debian, Fedora, Raspberry Pi OS)

#### 1. Ubuntu / Debian / Raspberry Pi OS (Raspbian Bookworm 64-bit):
```bash
sudo apt update && sudo apt install -y curl git
# Pasang Node.js LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs chromium-browser
```
*(Catatan: Untuk Raspberry Pi 4 atau 5, pastikan menggunakan OS 64-bit agar decoding video berjalan optimal).*

#### 2. Fedora / Red Hat Enterprise Linux:
```bash
sudo dnf install -y curl git
sudo dnf module install -y nodejs:20/common # atau pasang nodejs 22
sudo dnf install -y chromium
```

#### 3. Instal Dependensi Proyek:
```bash
cd signage-node
npm install
# Atau jika menggunakan pnpm: pnpm install
```

---

### B. Microsoft Windows (Windows 10 / 11 / Windows IoT Enterprise)
1. Unduh dan pasang **Node.js LTS** dari [nodejs.org](https://nodejs.org/).
2. Buka **Command Prompt (cmd)** atau **PowerShell**:
   ```powershell
   cd \path\to\DigitalSignage\signage-node
   npm install
   # Atau jika menggunakan pnpm: pnpm install
   ```

---

### C. Apple macOS (Intel & Apple Silicon M1/M2/M3)
1. Pasang Node.js menggunakan Homebrew atau installer resmi:
   ```bash
   brew install node@22
   ```
2. Instal dependensi:
   ```bash
   cd /path/to/DigitalSignage/signage-node
   npm install
   # Atau jika menggunakan pnpm: pnpm install
   ```

---

## 5. Panduan Menjalankan & Menghentikan Aplikasi (Run & Stop)

### A. Menjalankan Web Player Menggunakan Perintah `npm` (Semua Platform)

1. **Build Produksi**:
   ```bash
   cd signage-node
   npm run build
   ```
2. **Memulai Web Player**:
   ```bash
   npm start
   ```
   * *Web Player akan aktif di:* `http://localhost:5174` (atau `http://<IP_KOMPUTER>:5174`).

3. **Menjalankan Mode Kiosk Layar Penuh Otomatis**:
   * **Ubuntu / Debian / Raspberry Pi OS**:
     ```bash
     google-chrome --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     # Atau jika menggunakan chromium:
     chromium-browser --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```
   * **Microsoft Windows (Command Prompt / Shortcut)**:
     ```cmd
     chrome.exe --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```
   * **Apple macOS**:
     ```bash
     /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```
   *(Parameter `--autoplay-policy=no-user-gesture-required` menjamin seluruh tayangan video langsung memutar audio aktif sejak detik pertama).*

---

### B. Cara Menghentikan Web Player (Stop Service)

#### 1. Jika Berjalan di Terminal Aktif:
* Tekan kombinasi tombol **`Ctrl + C`**.

#### 2. Jika Berjalan di Latar Belakang (Background Service):
* **Linux (Ubuntu, Fedora, Raspberry Pi) / macOS**:
  ```bash
  npm run stop
  # Atau perintah manual:
  pkill -f 'vite --port 5174' 2>/dev/null || pkill -f 'apps/web' 2>/dev/null || true
  ```
* **Microsoft Windows (PowerShell)**:
  ```powershell
  Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*apps/web*" } | Stop-Process -Force
  ```
* **Menutup Jendela Kiosk Chrome**:
  * Hubungkan keyboard fisik dan tekan tombol **`Alt + F4`** (Linux/Windows) atau **`Cmd + Q`** (macOS).

---

## 6. Konfigurasi Aplikasi (Player Config)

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

### C. Menjalankan & Menghentikan Shell Desktop Tauri (Kiosk Windows / Ubuntu / macOS)

#### Prasyarat Sistem untuk Tauri 2 (`pnpm tauri dev` / `pnpm tauri build`):
Tauri membutuhkan Rust compiler (`cargo`, `rustc`) dan pustaka pengembangan sistem C/GUI pada masing-masing sistem operasi:

1. **Rust Toolchain (Wajib untuk Semua OS)**:
   * Instal melalui `rustup`:
     ```bash
     curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
     source "$HOME/.cargo/env"
     ```
   * Verifikasi instalasi:
     ```bash
     cargo --version
     rustc --version
     ```

2. **Linux (Ubuntu / Debian)**:
   * Instal paket dependensi sistem GTK3, WebKit2GTK, GStreamer multimedia codecs, dan SSL:
     ```bash
     sudo apt update && sudo apt install -y \
       build-essential \
       curl \
       wget \
       file \
       libssl-dev \
       libgtk-3-dev \
       libwebkit2gtk-4.1-dev \
       libayatana-appindicator3-dev \
       librsvg2-dev \
       gstreamer1.0-plugins-base \
       gstreamer1.0-plugins-good \
       gstreamer1.0-plugins-bad \
       gstreamer1.0-plugins-ugly \
       gstreamer1.0-libav \
       gstreamer1.0-gl \
       gstreamer1.0-vaapi
     ```
   *(Catatan: Paket `gstreamer1.0-plugins-bad` wajib dipasang agar WebKit2GTK dapat memproses WebVTT subtitle encoder dan parsing stream video lanjutan tanpa degradasi).*

3. **Microsoft Windows**:
   * **Microsoft Visual Studio C++ Build Tools**:
     Unduh dan pasang Visual Studio Installer (pilih workload *"Desktop development with C++"*).
   * **WebView2 Runtime**:
     Bawaan pada Windows 10 & 11 (Evergreen Bootstrapper).
   * **Rust Windows MSVC**:
     Jalankan `rustup default stable-x86_64-pc-windows-msvc`.

4. **Apple macOS**:
   * **Xcode Command Line Tools**:
     ```bash
     xcode-select --install
     ```
   * Rust via `rustup` (`rustup default stable`).

---

#### Menjalankan Desktop Shell:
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
