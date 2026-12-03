# signage-node — Aplikasi Layar Digital Signage (Player Core & Shells)

Dokumen ini merangkum tujuan, struktur berkas, persyaratan sistem/hardware/jaringan, daftar pustaka dependensi, langkah-langkah instalasi, dan panduan lengkap konfigurasi jaringan LAN untuk menghubungkan `signage-node` ke `signage-server`.

> **Acuan Spesifikasi Teknis Lengkap**: Lihat [Specification Design Document (SDD)](../docs/SPECIFICATION_DESIGN_DOCUMENT.md) untuk detail arsitektur Hexagonal Player Core, antarmuka adapter, state machine node, protokol komunikasi, dan Bill of Materials dependensi *fresh installation*.

---

## 1. Tujuan Aplikasi
`signage-node` adalah aplikasi klien layar (*player display*) digital signage yang dirancang untuk beroperasi secara mandiri dan *offline-first*. Aplikasi ini ditujukan untuk memutar video promosi, informasi, dan pengumuman pada monitor display 46"–85" 16:9 (1080p Full HD hingga 4K Ultra HD) di lingkungan Linux (Ubuntu / Debian / Raspberry Pi OS 64-bit), Microsoft Windows, maupun Apple macOS.

### Fitur Utama:
* **Offline-First & Otonom**: Tayangan konten tidak bergantung pada ketersediaan koneksi jaringan. Jika server mati atau jaringan LAN terputus hingga berhari-hari, tayangan tetap berjalan mulus tanpa henti dari cache lokal IndexedDB tanpa layar hitam (*blank screen*).
* **Koneksi Outbound-Only**: Node hanya membuka koneksi keluar ke port HTTP/WebSocket server (misal: `http://<IP_SERVER>:3000`). Komputer node **tidak memerlukan port masuk yang terbuka** (aman dari serangan jaringan eksternal).
* **Akselerasi Grafis & Audio Langsung Aktif**: Dirancang terintegrasi dengan peramban bawaan sistem operasi dalam mode Kiosk Fullscreen (`--kiosk --autoplay-policy=no-user-gesture-required`) untuk memastikan pemutaran video 60 FPS tanpa patah-patah dengan audio aktif seketika.
* **Sinkronisasi Manifest Atomik**: Menarik manifest bertanda tangan ES256, memverifikasi tanda tangan server, melakukan diff aset, mengunduh aset via Range HTTP paralel (maks 2), memvalidasi hash SHA-256, dan hanya mengaktifkan manifest baru setelah seluruh aset lengkap.
* **Dukungan Format Media**: Penayangan video (MP4 H.264 / HEVC H.265), gambar (JPG, PNG, WebP), audio wajib melalui HDMI dengan kontrol volume (`policy.volume`), streaming HLS, konten web/snapshot, animasi, dan widget.
* **Perintah Server Bertanda Tangan (`cmd.*`)**: Menjalankan perintah remote (`reload`, `restart`, `screenshot`, `freeze`, `reset`, `migrate`) hanya jika tanda tangan ES256 server valid.
* **Penguncian Layar & PIN Teknisi**: Form konfigurasi layar dilindungi overlay penguncian PIN dengan algoritma verifikasi PBKDF2-SHA256 (600.000 iterasi). Lima kali kesalahan input PIN memicu penguncian layar selama 5 menit beserta backoff eksponensial.
* **Telemetri & Antrean Offline**: Pengiriman heartbeat 30 detik ($\pm 10\%$ jitter) dan antrean event offline berkapasitas 1000 item (FIFO) dengan dukungan `Idempotency-Key`.
* **Arsitektur Shell Berlapis**: Logika tayang dan sinkronisasi berada pada **`Player Core` (TypeScript)**, dibungkus oleh shell platform tipis: **Native Platform Kiosk** / **Tauri 2 (Rust)** untuk Windows/Linux desktop, **Kotlin WebView** untuk Android, dan **Web Player/PWA** sebagai cadangan.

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
│   ├── desktop/                     # Desktop Shell Tauri 2 & Native Platform Kiosk Launcher
│   │   ├── src-tauri/
│   │   │   ├── src/main.rs          # Launcher otomatis browser native kiosk, TLS, keystore
│   │   │   ├── Cargo.toml           # Dependensi Rust: tauri 2, rustls, rusqlite, p256
│   │   │   └── tauri.conf.json      # Konfigurasi fullscreen, security CSP, updater
│   │   ├── package.json
│   │   └── tsconfig.json
│   ├── android/                     # Android Shell (Kotlin + WebView)
│   │   ├── app/src/main/
│   │   │   ├── AndroidManifest.xml  # HOME default launcher, screen pinning, WAKE_LOCK
│   │   │   └── java/org/signage/node/MainActivity.kt # WebView autoplay tanpa user gesture
│   │   └── build.gradle.kts
│   └── web/                         # Web Player Core UI (Vite + HTML5 Video/Audio)
│       ├── src/
│       │   ├── adapters/web.ts      # WebCrypto, IndexedDB, navigator device info
│       │   └── main.ts              # Alur setup, PIN teknisi, & penayangan konten di browser
│       ├── index.html
│       ├── vite.config.ts
│       ├── package.json
│       └── tsconfig.json
├── tools/
│   └── server-sim/                  # Mock Server untuk Pengujian Node Mandiri
├── test/
│   └── cross-repo.test.ts           # Uji integrasi end-to-end lintas repo (Server <-> Node)
├── package.json                     # Root pnpm monorepo
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

---

## 3. Prasyarat Hardware (Hardware Prerequisites)

Komputer display player dipasang di belakang layar TV/monitor display dan beroperasi terus-menerus (24/7).

| Komponen | Spesifikasi Minimum (Video 1080p 60fps) | Spesifikasi Rekomendasi (Video 4K / Multi-Layer) |
|---|---|---|
| **Tipe Perangkat** | Mini PC, Intel NUC, ASUS ExpertCenter, Lenovo Tiny, atau Raspberry Pi 4 Model B (4GB) | Mini PC Intel Core i3/i5 Generasi ke-11+, AMD Ryzen 4000/5000 Series, atau Raspberry Pi 5 (4GB/8GB) |
| **Processor (CPU)** | Dual-Core 64-bit x86-64 atau ARMv8 64-bit @ 1.8 GHz | Quad-Core x86-64 @ 2.0 GHz+ atau Quad-Core ARM Cortex-A76 @ 2.4 GHz |
| **GPU & Video Decoding** | GPU terintegrasi dengan akselerasi hardware decoding H.264 (AVC) | GPU terintegrasi (Intel Iris Xe, AMD Radeon, atau VideoCore VII) dengan decoding H.264, HEVC (H.265) 10-bit, dan VP9/AV1 |
| **Memori (RAM)** | 2 GB RAM (Rekomendasi Linux OS minimal) | 4 GB – 8 GB RAM DDR4 |
| **Media Penyimpanan (Disk)** | 16 GB SSD / eMMC / MicroSD High Endurance Class 10 | 32 GB – 128 GB SSD M.2 NVMe/SATA (menyimpan puluhan video promosi offline) |
| **Output Layar & Audio** | 1x Port HDMI 1.4+ (mendukung audio HDMI 48kHz stereo) | 1x atau 2x Port HDMI 2.0/2.1 (mendukung resolusi 3840x2160 @ 60Hz) |
| **Antarmuka Jaringan** | 100 Mbps Ethernet RJ45 atau Wi-Fi 4 (802.11n) | Gigabit Ethernet (1000BASE-T) berkabel (direkomendasikan) atau Wi-Fi 5 (802.11ac) dengan RSSI $\ge -65\text{ dBm}$ |
| **Aksesoris Tambahan** | Keyboard fisik USB sementara untuk memasukkan parameter konfigurasi pada saat instalasi awal | - |

---

## 4. Prasyarat Aplikasi & Daftar Dependency

### A. Prasyarat Sistem Operasi & Lingkungan
* **Sistem Operasi**:
  * **Linux (Sangat Disarankan untuk Display Node Kiosk)**: Ubuntu Desktop 22.04/24.04 LTS, Debian 12 Desktop, Raspberry Pi OS 64-bit (Desktop Bookworm), atau Fedora Workstation.
  * **Microsoft Windows**: Windows 10/11 Pro atau Windows 10 IoT Enterprise LTSC.
  * **Apple macOS**: macOS 12+ (pada Mac Mini display).
* **Node.js**: Versi **20.x LTS** atau **22.x LTS** (`>= 20.0.0`).
* **Package Manager**: **npm** (bawaan Node.js) atau **pnpm** (versi 9/10/12).
* **Peramban Web Kiosk**: Google Chrome, Chromium Browser, atau Microsoft Edge versi modern (versi 115+).

### B. Daftar Pustaka Dependensi (Runtime Libraries) & Fungsinya
| Pustaka / Modul | Versi | Fungsi & Peran dalam Sistem |
|---|---|---|
| `@noble/curves` | ^2.4.0 | Implementasi kurva eliptik NIST P-256 (secp256r1) murni JavaScript. Membuat pasangan kunci (keypair) layar dan tanda tangan digital ECDSA IEEE P1363 untuk setiap request REST `/api/v1/player/*` tanpa batasan browser WebCrypto. |
| `@noble/hashes` | ^2.4.0 | Implementasi murni JavaScript untuk SHA-256 dan PBKDF2 (600.000 iterasi). Memverifikasi integritas hash file video saat diunduh dan melindungi PIN teknisi dengan aman. |
| `@signage/protocol` | Lokal | Kontrak skema data, validasi Zod, dan framing subprotokol WebSocket `signage.v1`. |
| `@signage/engine` | Lokal | Mesin evaluasi aturan jadwal tayang berulang (RRULE) dan rotasi playlist video. |
| `IndexedDB` (`SignageAssetsDB`) | Bawaan Browser | Penyimpanan persisten lokal untuk file video/gambar dalam format Blob di hard drive/flash storage node, menjamin pemutaran video 100% offline. |
| `vite` | ^5.4.14 | Bundler & static web server untuk menyajikan antarmuka pemutar display. |
| `typescript` | ^5.7.3 | Jaminan tipe dan validasi statis kode sumber. |
| `Rust & Cargo` (Khusus Tauri Shell) | $\ge$ 1.75.0 | Compiler bahasa Rust yang dibutuhkan jika Anda menjalankan Desktop Shell (`pnpm tauri dev` atau `pnpm tauri build`). *(Tidak dibutuhkan jika menggunakan mode Web Player Kiosk)*. |

---

## 5. Panduan & Acuan Persyaratan Instalasi Desktop Shell Tauri 2 (Rust & C/C++ SDK)

Aplikasi `signage-node` menyediakan shell desktop native menggunakan **Tauri 2** yang memadukan logika frontend web dengan backend Rust berkemampuan tinggi.
Bagian ini adalah **panduan acuan resmi** untuk memastikan seluruh dependensi native terpenuhi sebelum menjalankan perintah `pnpm tauri dev` atau `pnpm tauri build`.

---

### A. Tabel Matriks Persyaratan Sistem Operasi & Pustaka Native

| Komponen / OS | Ubuntu / Debian / Raspberry Pi OS | Fedora / RHEL / CentOS | Arch Linux / Manjaro | Microsoft Windows | Apple macOS |
|---|---|---|---|---|---|
| **Rust Compiler & Cargo** | $\ge 1.75.0$ (via `rustup`) | $\ge 1.75.0$ (via `rustup`) | $\ge 1.75.0$ (via `rustup`) | $\ge 1.75.0$ (via `rustup`) | $\ge 1.75.0$ (via `rustup`) |
| **C/C++ Build Tools** | `build-essential` | `"C Development Tools and Libraries"` | `base-devel` | Visual Studio C++ Build Tools | Xcode Command Line Tools |
| **Web Engine WebView** | `libwebkit2gtk-4.1-dev` (atau `4.0`) | `webkit2gtk4.1-devel` | `webkit2gtk-4.1` | WebView2 (bawaan Windows 10/11) | WebKit (bawaan macOS) |
| **GUI Framework** | `libgtk-3-dev` | `gtk3-devel` | `gtk3` | Bawaan Win32/UWP | Bawaan AppKit |
| **Tray / AppIndicator** | `libayatana-appindicator3-dev` | `libayatana-appindicator-devel` | `libayatana-appindicator` | - | - |
| **Grafik SVG & TLS** | `librsvg2-dev`, `libssl-dev` | `librsvg2-devel`, `openssl-devel` | `librsvg`, `openssl` | - | - |

---

### B. Mengapa Muncul Error: `failed to run 'cargo metadata' ... No such file or directory (os error 2)`?

Error ini muncul ketika Anda mengeksekusi `pnpm tauri dev` di mesin yang baru diinstall (*fresh install*):
1. **Penyebab**: Tauri CLI (`@tauri-apps/cli`) mencoba menjalankan perintah sistem `cargo metadata` untuk membaca manifest workspace Rust di folder `src-tauri`.
2. **Arti `os error 2` (`ENOENT`)**: Sistem operasi tidak dapat menemukan program biner `cargo` di dalam variabel lingkungan `$PATH`.
3. **Penyelesaian**: Pasang Rust toolchain melalui `rustup`, jalankan `source "$HOME/.cargo/env"`, dan pastikan pustaka C/WebKit di atas telah terpasang.

---

### C. Metode 1: Pemasangan Otomatis via Skrip 1-Klik (Linux / macOS)

Repositori `signage-node` telah menyertakan skrip otomatis yang mendeteksi OS, menginstal paket sistem yang kurang, dan memasang Rust toolchain:

```bash
cd DigitalSignage/signage-node

# 1. Jalankan skrip installer prasyarat
./install-tauri-prereqs.sh

# 2. Muat Cargo ke sesi terminal saat ini (WAJIB agar biner cargo langsung dikenali!)
source "$HOME/.cargo/env"

# 3. Jalankan Desktop Shell Tauri
pnpm start:desktop
# Atau secara manual:
cd apps/desktop && pnpm tauri dev
```

---

### D. Metode 2: Pemasangan Manual Berdasarkan Platform OS

#### 1. Linux Ubuntu / Debian / Raspberry Pi OS 64-bit (Desktop Bookworm):
```bash
# A. Update dan pasang pustaka pengembangan native
sudo apt update && sudo apt install -y build-essential curl wget file libssl-dev libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev

# B. Pasang Rust & Cargo compiler via rustup resmi
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y

# C. Muat Cargo ke terminal aktif (PENTING!)
source "$HOME/.cargo/env"

# D. Uji kesiapan Cargo
cargo --version
```
*(Catatan: Untuk Raspberry Pi 4 atau 5, pastikan memakai OS versi 64-bit agar performa rendering WebKit maksimal).*

#### 2. Linux Fedora / Red Hat / CentOS / Rocky:
```bash
# A. Pasang grup compiler C dan header WebKit
sudo dnf groupinstall -y "C Development Tools and Libraries"
sudo dnf install -y curl wget webkit2gtk4.1-devel gtk3-devel libayatana-appindicator-devel librsvg2-devel openssl-devel

# B. Pasang Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
```

#### 3. Arch Linux / Manjaro:
```bash
sudo pacman -Syu --needed base-devel curl wget webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg openssl
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
```

#### 4. Microsoft Windows (Windows 10 / 11 / Windows IoT Enterprise):
1. **Pasang Visual Studio C++ Build Tools**:
   * Unduh installer: [visualstudio.microsoft.com/visual-cpp-build-tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/).
   * Saat memilih komponen, centang beban kerja **"Desktop development with C++"** (*Pengembangan desktop dengan C++*) lalu selesaikan instalasi.
2. **Pasang Rust & Cargo**:
   * Unduh file installer resmi: [https://win.rustup.rs](https://win.rustup.rs).
   * Buka file `rustup-init.exe`, tekan angka **1** lalu tekan **Enter** untuk memilih opsi default.
3. **Restart Terminal**:
   * Tutup dan buka kembali jendela PowerShell atau Command Prompt baru agar variabel `$PATH` diperbarui secara global.
   * Ketik `cargo --version` untuk memastikan Cargo terdeteksi.

#### 5. Apple macOS:
```bash
xcode-select --install
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"
```

---

### E. Metode 3: Alternatif "Zero-Rust" (Sangat Disarankan untuk Display Node Produksi)

Jika perangkat layar display Anda adalah Mini PC dengan kapasitas memori/storage terbatas (misal: RAM 2 GB), Anda **TIDAK WAJIB mengompilasi Rust atau menggunakan `pnpm tauri dev`**!

Aplikasi `signage-node` menyediakan mode **Native Kiosk Browser** yang menggunakan mesin peramban bawaan sistem operasi:
1. Jalankan layanan:
   ```bash
   cd signage-node
   npm start
   ```
2. Buka peramban bawaan dalam mode Layar Penuh Kiosk:
   * **Linux**:
     ```bash
     google-chrome --kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```
   * **Windows**:
     ```cmd
     msedge.exe --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```
*Keunggulan mode ini: 100% bebas dari instalasi compiler Rust/C++, proses startup instan, dan performa akselerasi video decoding GPU 60 FPS yang sama persis.*

---

## 6. Langkah-langkah Instalasi Lengkap (Fresh Machine)

### Langkah 1: Kloning Repositori dari GitHub
Buka terminal pada komputer node dan jalankan:
```bash
git clone https://github.com/gdebig/DigitalSignage.git
cd DigitalSignage/signage-node
```

### Langkah 2: Menginstal Dependensi Sistem Berdasarkan OS

#### A. Ubuntu / Debian / Raspberry Pi OS (64-bit):
```bash
sudo apt update && sudo apt install -y curl git
# Pasang Node.js 22 LTS
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs chromium-browser
```

#### B. Fedora / Rocky Linux:
```bash
sudo dnf install -y curl git
sudo dnf module install -y nodejs:20/common
sudo dnf install -y chromium
```

#### C. Microsoft Windows:
1. Unduh dan instal **Node.js LTS** dari situs resmi [nodejs.org](https://nodejs.org/).
2. Pastikan Microsoft Edge atau Google Chrome telah terpasang.

#### D. Apple macOS:
```bash
brew install node@22
```

### Langkah 3: Menginstal Dependensi Node.js Proyek
Jalankan perintah berikut di direktori `signage-node`:
```bash
npm install
# Atau jika menggunakan pnpm:
pnpm install
```

### Langkah 4: Melakukan Kompilasi Berkas Produksi (Build)
```bash
npm run build
# Atau jika menggunakan pnpm:
pnpm build
```

---

## 7. Langkah-langkah Konfigurasi Koneksi Jaringan LAN & Pairing

Ikuti panduan berikut agar `signage-node` dapat terhubung ke `signage-server` melalui jaringan LAN secara otomatis:

### A. Memastikan Jaringan & Konektivitas ke Server
1. Hubungkan komputer node ke switch/router LAN yang sama dengan server (melalui kabel Ethernet atau Wi-Fi).
2. Arsitektur `signage-node` adalah **Outbound-Only**. Anda **TIDAK PERLU membuka port firewall masuk** pada komputer node.
3. Uji apakah node dapat berkomunikasi dengan server. Buka terminal node dan ketik:
   ```bash
   curl -I http://<IP_LAN_SERVER>:3000/healthz
   ```
   *(Ganti `<IP_LAN_SERVER>` dengan IP server Anda, misal: `192.168.1.100`)*.
   *Respons yang diharapkan:* `HTTP/1.1 200 OK` dengan body `{"status":"ok"}`.

---

### B. Menjalankan Player Layar Penuh (Kiosk Mode)

> **Catatan Keamanan (`ND-02` / `SN0-3`):** Vite dev server (`pnpm dev` / `npm start`) dan `vite preview` (`pnpm start:prod`) **hanya untuk pengembangan/pengujian lokal dan tidak untuk produksi**. Kedua skrip tersebut dikunci mengikat loopback `127.0.0.1:5174` saja (tidak boleh diekspos ke LAN / `0.0.0.0`). Pada perangkat produksi, gunakan layanan host lokal terisolasi (`127.0.0.1:5174`) dengan unit `systemd` dan firewall `nftables` sesuai `docs/SECURITY.md`.

#### Cara 1: Menjalankan Secara Lokal (`127.0.0.1:5174`) & Browser Kiosk Native
1. **Nyalakan Web Player (Loopback `127.0.0.1` saja)**:
   ```bash
   cd signage-node
   pnpm start:prod
   ```
   *(Web player hanya mendengarkan pada `http://127.0.0.1:5174` — tidak membuka port ke LAN).*

2. **Buka Browser dalam Mode Kiosk Layar Penuh**:
   * **Linux (Ubuntu / Debian / Raspberry Pi OS)**:
     ```bash
     google-chrome --kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required http://localhost:5174/
     # Atau jika menggunakan chromium:
     chromium-browser --kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```
   * **Microsoft Windows (Command Prompt / Shortcut)**:
     ```cmd
     msedge.exe --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     :: Atau Google Chrome:
     chrome.exe --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```
   * **Apple macOS**:
     ```bash
     /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     ```

#### Cara 2: Menggunakan Desktop Shell (Tauri 2 Kiosk Launcher)
```bash
cd apps/desktop
pnpm tauri dev
```
*(Launcher Rust secara otomatis menyalakan server lokal dan memicu browser native platform dalam mode fullscreen kiosk).*

---

### C. Alur Registrasi & Pairing Layar (Langkah Demi Langkah)

Ketika player pertama kali dibuka pada layar display, berikut langkah-langkah yang harus dilakukan teknisi:

```
+--------------------------------------------------------------------------------+
|                        SETUP & REGISTRASI LAYAR DISPLAY                       |
|                                                                                |
|  1. Masukkan URL Server CMS : [ http://192.168.1.100:3000 ]                   |
|  2. Masukkan Nama Layar     : [ Layar Lobby Utama Gedung A ]                  |
|  3. Buat PIN Teknisi (6-ang): [ 123456 ]                                       |
|                                                                                |
|                           [ DAFTARKAN LAYAR ]                                  |
+--------------------------------------------------------------------------------+
```

1. **Memasukkan Parameter Pengaturan**:
   * Tancapkan keyboard fisik USB ke komputer node.
   * **URL Server CMS**: Masukkan alamat IP LAN server beserta port 3000, contoh: `http://192.168.1.100:3000`.
   * **Nama Layar**: Masukkan nama pengenal display (contoh: *Lobby Utama*, *Lantai 2 Barat*, dll.).
   * **PIN Teknisi**: Masukkan 6 angka rahasia (contoh: `123456`). PIN ini diperlukan jika sewaktu-waktu teknisi ingin mengubah konfigurasi server di kemudian hari.
2. **Mendapatkan Kode Pairing**:
   * Klik tombol **"Daftarkan Layar"**.
   * Layar display akan memunculkan dialog berisi **Kode Pairing 6-Karakter** (contoh: `K7X-99P`).
3. **Mengotorisasi Pairing di CMS Server**:
   * Dari komputer operator/admin, buka peramban dan akses CMS Server di `http://192.168.1.100:3000/`.
   * Buka menu **"Kelompok & Layar"**.
   * Klik tombol **"Pasangkan Layar"** (Pair Screen).
   * Masukkan kode pairing yang tertera pada layar monitor (`K7X-99P`), pilih kelompok layar (misal: *Kelompok Lobby*), dan klik **Konfirmasi**.
4. **Sinkronisasi Otomatis & Pemutaran Video**:
   * Dalam hitungan 2–3 detik, node akan mendeteksi otorisasi dari server.
   * Node secara otomatis membuat kunci kriptografis ECDSA P-256 lokal.
   * Node mengunduh manifes playlist dan mulai mengunduh file video ke database IndexedDB lokal (`SignageAssetsDB`).
   * Begitu file video selesai diunduh dan hash SHA-256 diverifikasi, pemutar langsung menayangkan video secara otomatis dalam loop tanpa jeda!

---

### D. Menguji Keandalan Mode Offline (Offline-First)

Untuk memverifikasi bahwa layar Anda telah siap untuk kondisi produksi:
1. Saat video sedang berputar di layar, **cabut kabel LAN** atau matikan server sementara.
2. Perhatikan layar display: **Video tetap berputar mulus tanpa henti**, tidak ada jeda, dan tidak ada layar hitam (*blank*).
3. Sambungkan kembali kabel LAN: Node akan otomatis mendeteksi koneksi pulih, menyambungkan kembali WebSocket ke server, dan memperbarui status telemetri ke CMS.

---

### E. Konfigurasi Autostart saat Komputer Dinyalakan (Auto Boot)

Agar komputer display langsung memutar video saat listrik menyala tanpa campur tangan manusia:

#### 1. Linux Ubuntu / Debian Desktop:
Buat berkas autostart di folder user:
```bash
mkdir -p ~/.config/autostart
nano ~/.config/autostart/signage-kiosk.desktop
```
Isi dengan:
```ini
[Desktop Entry]
Type=Application
Name=Signage Node Kiosk
Exec=/bin/bash -c "cd /home/ubuntu/DigitalSignage/signage-node && npm start & sleep 3 && chromium-browser --kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required http://localhost:5174/"
Hidden=false
NoDisplay=false
X-GNOME-Autostart-enabled=true
```

#### 2. Microsoft Windows:
1. Tekan tombol `Win + R`, ketik `shell:startup` lalu tekan Enter.
2. Buat file batch bernama `start-signage.bat` di dalam folder tersebut:
   ```bat
   @echo off
   cd /d "C:\path\to\DigitalSignage\signage-node"
   start /b npm start
   timeout /t 3
   start msedge.exe --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
   ```

---

### F. Pintasan Tombol Keyboard Teknisi (Hotkeys)

* **`Ctrl + S`**: Membuka dialog konfigurasi/re-pairing layar (memerlukan input PIN teknisi 6 digit).
* **`Alt + F4` (Windows/Linux)** atau **`Cmd + Q` (macOS)**: Menutup jendela pemutar Kiosk.
* **`F11`**: Toggle mode layar penuh (*fullscreen*).

---

### G. Panduan Pemecahan Masalah Jaringan (Troubleshooting)

| Gejala Masalah | Penyebab Umum | Solusi Perbaikan |
|---|---|---|
| **Layar menampilkan "Gagal terhubung ke Server" saat setup** | Alamat IP salah, kabel LAN terputus, atau firewall server aktif. | 1. Cek kabel LAN dan pastikan lampu indikator port menyala.<br>2. Pastikan server berjalan dan parameter `HOST=0.0.0.0` di file `.env` server.<br>3. Jalankan `sudo ufw allow 3000/tcp` di server untuk membuka port. |
| **Video memutar gambar tetapi tidak ada suara** | Kebijakan browser memblokir audio tanpa interaksi user. | Pastikan parameter `--autoplay-policy=no-user-gesture-required` ditambahkan saat meluncurkan Chrome/Edge. |
| **Layar menampilkan kode pairing berulang kali** | Operator belum memasukkan kode pairing pada Admin CMS server. | Buka CMS di `http://<IP_SERVER>:3000`, masuk ke menu "Kelompok & Layar" dan selesaikan proses pairing. |
| **Video mengalami patah-patah / stutter** | Akselerasi hardware decoding GPU belum aktif di OS. | 1. Gunakan peramban Google Chrome atau Microsoft Edge modern.<br>2. Pada Raspberry Pi, pastikan menggunakan OS versi 64-bit dan driver grafis KMS aktif. |

---

## 8. Cara Menghentikan Node (Stop Service)

* **Menutup Jendela Kiosk**: Hubungkan keyboard fisik dan tekan `Alt + F4` (Linux/Windows) atau `Cmd + Q` (macOS).
* **Menghentikan Service Player di Terminal**: Tekan `Ctrl + C`.
* **Menghentikan Service di Latar Belakang**:
  ```bash
  npm run stop
  # Atau skrip stop terpusat:
  ./stop.sh
  ```
