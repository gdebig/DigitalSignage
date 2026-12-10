# Platform Digital Signage (Enterprise Multi-Screen System)

Repositori ini memuat sistem digital signage lengkap yang terdiri dari dua komponen utama:
1. [`signage-server`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-server/README.md) &mdash; Backend REST & Realtime WebSocket Fastify + Admin Web CMS (React).
2. [`signage-node`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/README.md) &mdash; Klien pemutar layar (*display player*) otonom berbasis *offline-first* yang berjalan pada peramban Kiosk, desktop, maupun Android.

Keduanya berkomunikasi melalui kontrak protokol kriptografis yang identik ([`PROTOCOL_CONTRACT.md`](signage-server/docs/PROTOCOL_CONTRACT.md)).

> [!TIP]
> **Panduan Instalasi & Operasional Produksi (Fresh Installation)**:
> Baca [Panduan Produksi Digital Signage](docs/PRODUCTION_GUIDE.md) untuk persyaratan hardware, OS, library, langkah *fresh installation* (`signage-server` & `signage-node` Profil A/B), hardening keamanan, serta panduan penggunaan harian CMS dan perangkat layar.
>
> **Dokumentasi Arsitektur & Spesifikasi Lengkap (SDD)**:
> Baca [Specification Design Document (SDD)](docs/SPECIFICATION_DESIGN_DOCUMENT.md) untuk rincian arsitektur menyeluruh, skema data, spesifikasi REST/WebSocket API, state machine node, daftar lengkap dependensi (BOM), dan blueprint *fresh installation* untuk `signage-server` dan `signage-node`.

---

## 1. Daftar Berkas & Dependensi yang TIDAK Diunggah ke GitHub (Non-Git Artifacts)

Demi kepatuhan terhadap standar keamanan, batas ukuran berkas GitHub (maks. 100 MB), dan kebersihan kode sumber, berkas-berkas berikut **secara otomatis diabaikan oleh `.gitignore`** dan tidak ada di GitHub:

| Kategori | Pola Berkas / Folder | Alasan Tidak Di-upload | Cara Mendapatkannya di Lingkungan Baru |
| :--- | :--- | :--- | :--- |
| **Node.js Packages** | `node_modules/`, `.pnpm-store/` | Berkas pustaka pihak ketiga berukuran ratusan MB dan bersifat platform-dependent. | Terunduh otomatis saat menjalankan `npm install` atau `pnpm install`. |
| **Biner & Crate Rust** | `target/`, `src-tauri/target/`, `*.rlib`, `*.so`, `*.exe` | Biner hasil kompilasi native berukuran sangat besar (100–300 MB) dan hanya berjalan di mesin pembuatnya. | Dibuat otomatis saat build desktop: `cargo build` atau `pnpm tauri build`. |
| **Hasil Build Produksi** | `dist/`, `build/` | Berkas minified JavaScript dan CSS hasil kompilasi TypeScript dan Vite. | Dihasilkan kembali secara otomatis melalui perintah `npm run build`. |
| **Media Video Besar** | `signage-server/data/media/*.mp4` (> 50 MB) | Batas kuota file GitHub adalah 100 MB. Berkas video merupakan data konten dinamis pengguna. | Diunggah langsung oleh operator melalui halaman CMS Web (menu *Media Library*). |
| **Kunci Rahasia & Sesi** | `.env`, `.env.local`, `*.key`, `*.pem` | Alasan keamanan agar token rahasia, fingerprint CA, dan sertifikat TLS privat tidak bocor ke publik. | Disalin dari contoh template `.env.example` dan digenerate otomatis saat setup pertama. |

> [!NOTE]
> **Prinsip "Git Clone to Run":**
> Repositori ini dirancang agar setelah Anda melakukan `git clone`, Anda **cukup menjalankan `npm install` dan `npm run build`** untuk merestorasi seluruh dependensi dan berkas siap jalan secara lengkap tanpa perlu mengunduh berkas manual dari luar.

---

## 2. Persyaratan Sistem & Lingkungan

Sebelum memulai, pastikan mesin server dan mesin layar Anda telah terpasang perangkat lunak dasar:

### A. Untuk Server (`signage-server`):
* **OS**: Linux (Ubuntu 20.04/22.04/24.04 LTS, Debian 11/12, Fedora 39/40), Windows 10/11/Server, atau macOS.
* **Hardware**: Minimal 2 Core CPU, 2 GB RAM, dan 20 GB SSD.
* **Perangkat Lunak**: **Node.js LTS** (versi 20 atau 22) & **Git**.

### B. Untuk Layar / Display Player (`signage-node`):
* **OS**: Linux (Ubuntu Desktop 20.04/22.04/24.04 LTS, Debian 11/12, Fedora 39/40, Raspberry Pi OS 64-bit), Windows 10/11/IoT Enterprise, atau macOS.
* **Hardware**: Komputer mini / PC Kiosk / Raspberry Pi 4/5 dengan output HDMI (audio & video ke TV), minimal 2 GB RAM (rekomendasi 4 GB).
* **Perangkat Lunak Inti**: **Node.js LTS** (versi 20 atau 22) dan **Google Chrome / Chromium / Edge**.
* **Pustaka Tambahan Khusus Desktop Shell Tauri 2 (`pnpm tauri dev`)**:
  * **Rust & Cargo** ($\ge 1.75.0$ via rustup).
  * **Linux**: `build-essential`, `libwebkit2gtk-4.1-dev` (atau 4.0), `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libssl-dev`.
  * **Windows**: Visual Studio C++ Build Tools ("Desktop development with C++").
  * **macOS**: Xcode Command Line Tools (`xcode-select --install`).
  *(Catatan: Jika menjalankan mode Web Player Kiosk bawaan, pustaka Rust/C++ ini **tidak diperlukan**).*

---

## 3. Panduan Langkah Demi Langkah: Dari `git clone` hingga Berjalan di Production

Ikuti panduan berikut langkah demi langkah. Panduan ini dirancang agar pengguna biasa dapat menjalankan sistem secara mandiri:

### LANGKAH 1: Mengunduh Kode Sumber (Git Clone)
Buka terminal (Linux/macOS) atau PowerShell (Windows), lalu klon repositori:
```bash
git clone https://github.com/gdebig/DigitalSignage.git
cd DigitalSignage
```

---

### LANGKAH 2: Menginstal & Menjalankan `signage-server`

1. **Masuk ke folder server**:
   ```bash
   cd signage-server
   ```
2. **Instal seluruh library dependensi**:
   ```bash
   npm install
   # (Atau gunakan: pnpm install jika pnpm terpasang)
   ```
   *Perintah ini akan membaca `package.json` dan otomatis mengunduh semua pustaka yang dibutuhkan.*

3. **Siapkan file konfigurasi `.env`** (khususnya jika menjalankan mode `NODE_ENV=production` atau ingin mengganti port / IP LAN):
   ```bash
   cp .env.example .env
   ```
   Edit `.env` sesuai kebutuhan mesin server (contoh menjalankan di port `8000` pada jaringan LAN HTTP):
   ```env
   HOST=0.0.0.0
   PORT=8000
   NODE_ENV=production
   SECURE_CONNECTION=0
   ALLOW_INSECURE_DEV_COOKIE=true
   STORAGE_DIR=./data

   # Generate dengan: openssl rand -hex 32
   COOKIE_SECRET=<tempel-hasil-openssl-rand-hex-32>
   # Opsional: kunci enkripsi tetap untuk signing-key.json & TOTP (generate: openssl rand -hex 32)
   # SECRETS_KEY=<tempel-hasil-openssl-rand-hex-32>

   ADMIN_INITIAL_USERNAME=admin
   # Wajib >= 12 karakter & bukan sandi bawaan (Admin123456!) saat NODE_ENV=production
   ADMIN_INITIAL_PASSWORD=<sandi-kuat-minimal-12-karakter>

   # Kosongkan saat SECURE_CONNECTION=0 (LAN HTTP); wajib 64-hex SHA-256 Root CA saat SECURE_CONNECTION=1 (HTTPS)
   ROOT_CA_FINGERPRINT=
   ```
   *(Catatan: Anda juga bisa menimpa port sekali jalan dari terminal tanpa mengedit `.env`, misalnya: `HOST=0.0.0.0 PORT=8000 npm start`.)*

4. **Kompilasi kode server & CMS**:
   ```bash
   npm run build
   ```
   *Perintah ini akan mengompilasi TypeScript backend, memverifikasi route gate (`72 routes verified`), dan membuat bundel frontend CMS di dalam folder `apps/cms/dist`.*

5. **Jalankan server produksi**:
   ```bash
   npm start
   ```
   *Server akan aktif dan menampilkan pesan:*
   ```text
   [signage-server] Server listening on http://0.0.0.0:8000
   ```
   *(Jika port tidak diubah di `.env`, default adalah `3000`.)*

6. **Akses Dashboard CMS**:
   * Buka peramban di komputer Anda: `http://localhost:<PORT>` atau `http://<IP_LAN_SERVER>:<PORT>` (misal `http://10.7.98.254:8000`).
   * **Login Admin Pertama Kali**:
     * Username: sesuai `ADMIN_INITIAL_USERNAME` (default `admin`).
     * Password: sesuai `ADMIN_INITIAL_PASSWORD` pada `.env` (jika `NODE_ENV=development` tanpa `.env`, default `Admin123456!`).
     * Selesaikan tantangan Captcha 5 karakter anti-bot (klik gambar untuk mengganti captcha).
   * Masuk ke tab **Kelompok & Layar** untuk melihat daftar layar yang siap dipasangkan.

---

### LANGKAH 3: Menginstal & Menjalankan `signage-node` (Player Display)

Lakukan langkah ini di komputer atau mini PC yang terhubung ke monitor TV display:

1. **Buka terminal baru dan masuk ke folder node**:
   ```bash
   cd DigitalSignage/signage-node
   ```
2. **Instal seluruh library dependensi**:
   ```bash
   npm install
   # (Atau gunakan: pnpm install jika pnpm terpasang)
   ```
3. **Kompilasi Web Player**:
   ```bash
   npm run build
   ```
4. **Pilih Metode Menjalankan Pemutar Layar (Pilih Opsi A atau Opsi B)**:

   Anda dapat menjalankan `signage-node` menggunakan dua metode sesuai kebutuhan perangkat keras:

   #### 🟢 OPSI A: Web Player Kiosk Native (Direkomendasikan — Bebas Dependensi Rust)
   Metode ini adalah opsi **terbaik dan paling ringan untuk PC display display produksi** (Mini PC, NUC, Raspberry Pi). Tidak memerlukan compiler Rust/C++ yang berat dan langsung memanfaatkan akselerasi hardware grafis 60 FPS:
   1. Jalankan layanan:
      ```bash
      npm start
      ```
   2. Buka peramban bawaan dalam mode Layar Penuh Kiosk:
      * **Linux (Ubuntu / Debian / Raspberry Pi OS)**:
        ```bash
        google-chrome --kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required http://localhost:5174/
        # Atau jika menggunakan chromium:
        chromium-browser --kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required http://localhost:5174/
        ```
      * **Microsoft Windows (Command Prompt / PowerShell)**:
        ```cmd
        msedge.exe --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
        :: Atau Google Chrome:
        chrome.exe --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
        ```
      * **Apple macOS**:
        ```bash
        /Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
        ```
      *(Flag `--autoplay-policy=no-user-gesture-required` menjamin video dan suara langsung aktif tanpa interaksi mouse/klik).*

   ---

   #### 🔵 OPSI B: Desktop Shell Tauri 2 (`pnpm tauri dev`)
   Metode ini menjalankan shell desktop native berbasis Rust. Jika Anda menjalankan perintah `pnpm tauri dev` di mesin yang baru diinstall (*fresh install*), **compiler Rust (`cargo`) dan pustaka C/WebKit wajib terpasang**, jika tidak maka akan muncul error:
   ```text
   failed to run 'cargo metadata' command: No such file or directory (os error 2)
   ```

   **1. Panduan Pemasangan Prasyarat Tauri 2:**

   * **Cara 1: Pemasangan Otomatis (Linux / macOS)**
     Jalankan skrip yang telah disediakan di repositori:
     ```bash
     cd DigitalSignage/signage-node
     ./install-tauri-prereqs.sh
     source "$HOME/.cargo/env"
     ```

   * **Cara 2: Pemasangan Manual Berdasarkan OS**
     * **Ubuntu / Debian / Raspberry Pi OS (64-bit)**:
       ```bash
       sudo apt update && sudo apt install -y build-essential curl wget file libssl-dev libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
       curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
       source "$HOME/.cargo/env"
       ```
     * **Fedora / Red Hat / CentOS**:
       ```bash
       sudo dnf groupinstall -y "C Development Tools and Libraries"
       sudo dnf install -y curl wget webkit2gtk4.1-devel gtk3-devel libayatana-appindicator-devel librsvg2-devel openssl-devel
       curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
       source "$HOME/.cargo/env"
       ```
     * **Microsoft Windows (Windows 10 / 11)**:
       1. Unduh dan pasang **Visual Studio C++ Build Tools** (centang paket *"Desktop development with C++"*).
       2. Unduh dan jalankan installer Rust dari [https://win.rustup.rs](https://win.rustup.rs) (pilih opsi 1: default).
       3. Tutup dan buka kembali terminal PowerShell baru, lalu verifikasi dengan `cargo --version`.
     * **Apple macOS**:
       ```bash
       xcode-select --install
       curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
       source "$HOME/.cargo/env"
       ```

   **2. Menjalankan Desktop Shell Tauri:**
   ```bash
   cd DigitalSignage/signage-node
   pnpm start:desktop
   # Atau:
   cd apps/desktop && pnpm tauri dev
   ```
   *(Aplikasi secara otomatis menyalakan dev server dan meluncurkan browser native dalam mode Kiosk fullscreen).*

---

### LANGKAH 4: Memasangkan Layar (Pairing Display)

1. Pada layar monitor yang baru dibuka (`http://localhost:5174`), akan muncul jendela formulir **Setup Layar Signage**:
   * **URL Server CMS**: Masukkan alamat server, misalnya `http://192.168.1.100:3000`.
   * **Nama Layar Monitor**: Beri nama pengenal, misalnya `Layar-Lobby-Utama`.
   * **PIN Keamanan**: Masukkan 6 digit angka (misalnya: `123456`) untuk proteksi lokal.
   * Klik tombol **Mulai Pasangkan Layar**.
2. Layar monitor akan menampilkan **8 karakter Kode Pairing** (misal: `AB12-CD34`).
3. Buka CMS Server di browser Anda (`http://<IP_SERVER>:<PORT>`), klik menu **Kelompok & Layar** &rarr; **Pasangkan Layar Baru**.
4. Masukkan 8 karakter kode pairing tersebut, lalu konfirmasi.
5. **Selesai!** Layar monitor akan seketika terhubung, mengunduh playlist dan aset video ke penyimpanan lokal (*IndexedDB cache*), dan langsung menayangkan video secara otomatis.

---

## 4. Cara Menghentikan Layanan (Stop Services)

Jika Anda ingin mematikan atau me-restart aplikasi:

### A. Jika Berjalan di Terminal Aktif:
* Cukup tekan **`Ctrl + C`** di jendela terminal yang sedang berjalan.

### B. Jika Berjalan di Latar Belakang (Background):
* **Menghentikan Server**:
  ```bash
  cd DigitalSignage/signage-server
  npm run stop
  # Atau: pkill -f 'node apps/server/dist/index.js'
  ```
* **Menghentikan Player**:
  ```bash
  cd DigitalSignage/signage-node
  npm run stop
  # Atau: pkill -f 'vite --port 5174'
  ```
* **Menutup Jendela Kiosk Fullscreen pada Layar**:
  * Tancapkan keyboard fisik ke PC layar dan tekan **`Alt + F4`** (Windows/Linux) atau **`Cmd + Q`** (macOS).
  * Tekan tombol **`Ctrl + S`** jika ingin membuka kembali formulir setup atau mengganti konfigurasi server.

---

## 5. Persyaratan Jaringan, Port & Keamanan

Sistem didesain dengan prinsip keamanan industri **Outbound-Only Connection**:

```
┌───────────────────────────────────────────────┐           ┌───────────────────────────────────────────────┐
│           signage-node (Layar Kiosk)          │           │           signage-server (Pusat CMS)          │
│                                               │           │                                               │
│ • Port Masuk (Inbound): TIDAK ADA (Aman)      │ ────────> │ • Port Masuk: 3000 (TCP)                      │
│ • Port Lokal: 5174 (Web Player Display)       │ (Outbound)│ • Protokol: HTTP REST & WebSocket (RFC 6455)  │
│ • Toleransi Jaringan Putus: hingga 72 jam     │           │ • Range Request: Dukungan HTTP 206 Partial    │
└───────────────────────────────────────────────┘           └───────────────────────────────────────────────┘
```

1. **Port Server (3000)**: Pastikan port 3000 pada mesin server dibuka pada firewall (*allow incoming TCP port 3000*) agar dapat diakses oleh komputer layar dan admin CMS:
   * *Ubuntu (UFW)*: `sudo ufw allow 3000/tcp`
   * *Windows Firewall*: Tambahkan inbound rule untuk port `3000`.
2. **Port Layar Node**: **TIDAK PERLU membuka port masuk apapun**. Layar hanya menghubungi server ke luar (*outbound connection*). Seluruh perintah dari server (*reload*, *restart*, *screenshot*) dikirim melalui WebSocket yang telah dibuka oleh layar.
3. **Ketahanan Offline**: Jika koneksi LAN terputus atau server dimatikan, layar display **tidak akan mati atau menampilkan layar hitam**, melainkan terus memutar video yang tersimpan di memori cache lokalnya.

---

## 6. Menggunakan Process Manager PM2 (Rekomendasi Lingkungan Produksi Permanen)

Untuk komputer server atau kiosk yang menyala 24/7 tanpa operator, gunakan **PM2** agar aplikasi otomatis menyala saat sistem dinyalakan ulang (*auto-start on boot*):

1. **Pasang PM2 secara global**:
   ```bash
   npm install -g pm2
   ```
2. **Jalankan signage-server dengan PM2**:
   ```bash
   cd DigitalSignage/signage-server
   pm2 start apps/server/dist/index.js --name "signage-server"
   ```
3. **Jalankan signage-node dengan PM2**:
   ```bash
   cd DigitalSignage/signage-node
   pm2 start "npm start" --name "signage-player"
   ```
4. **Simpan konfigurasi autostart**:
   ```bash
   pm2 save
   pm2 startup
   ```
   *(Salin dan jalankan perintah `sudo env PATH=...` yang dimunculkan oleh terminal).*

---

## 7. Panduan Pemecahan Masalah & Sinkronisasi Instalasi (Troubleshooting)

### A. Mengganti Port Server (Selain Port `3000`)
* **Sekali jalan lewat terminal:**
  ```bash
  cd DigitalSignage/signage-server
  HOST=0.0.0.0 PORT=8000 npm start
  ```
* **Permanen:** ubah `PORT=8000` (dan `HOST=0.0.0.0`) di `signage-server/.env`, buka port pada firewall (`sudo ufw allow 8000/tcp`), lalu restart server. Pada `signage-node`, masukkan URL server beserta port barunya (mis. `http://<IP_SERVER>:8000`).

### B. Dashboard CMS Bisa Diakses lewat `127.0.0.1`, tetapi Gagal (`Failed to connect`) lewat IP LAN
* **Penyebab:** `HOST` di `signage-server/.env` masih bernilai `127.0.0.1` (atau tidak diatur sehingga memakai default loopback `127.0.0.1`), sehingga server hanya mendengarkan koneksi lokal.
* **Solusi:**
  1. Edit `signage-server/.env` dan pastikan berisi:
     ```env
     HOST=0.0.0.0
     PORT=8000
     SECURE_CONNECTION=0
     ALLOW_INSECURE_DEV_COOKIE=true
     ```
  2. Restart server (`npm run stop && npm start`) dan pastikan log menampilkan `Server listening on http://0.0.0.0:<PORT>`.
  3. Buka port pada firewall server (`sudo ufw allow <PORT>/tcp`) jika diakses dari mesin lain di LAN.
  4. `ALLOW_INSECURE_DEV_COOKIE=true` (bersama `SECURE_CONNECTION=0`) **wajib** aktif bila mengakses CMS lewat `http://<IP_LAN>:<PORT>` tanpa HTTPS agar browser mau menyimpan cookie sesi login.

### C. Error `[SV-14] Boot produksi ditolak karena konfigurasi rahasia tidak aman`
* **Penyebab:** `NODE_ENV=production` aktif di `.env`, tetapi `COOKIE_SECRET`, `ADMIN_INITIAL_PASSWORD`, atau `ROOT_CA_FINGERPRINT` masih memakai nilai bawaan/placeholder.
* **Solusi:**
  * `COOKIE_SECRET`: isi nilai acak ≥ 32 byte hasil `openssl rand -hex 32`.
  * `ADMIN_INITIAL_PASSWORD`: isi sandi kuat ≥ 12 karakter, tidak sama dengan username, dan bukan sandi bawaan (`Admin123456!`).
  * `ROOT_CA_FINGERPRINT`:
    * Jika memakai **LAN HTTP (`SECURE_CONNECTION=0`)**: **kosongkan** (`ROOT_CA_FINGERPRINT=`).
    * Jika memakai **HTTPS (`SECURE_CONNECTION=1`)**: isi 64 karakter hex SHA-256 sertifikat Root CA (tanpa tanda `:`), diambil dengan:
      ```bash
      openssl x509 -in /path/to/root.crt -noout -fingerprint -sha256 \
        | sed 's/^.*=//; s/://g' | tr '[:upper:]' '[:lower:]'
      ```

### D. Error `Error: Unsupported state or unable to authenticate data` di `decryptPrivatePem` (`KeyService`)
* **Penyebab:** `data/signing-key.json` sebelumnya dibuat dan dienkripsi AES-256-GCM menggunakan `COOKIE_SECRET` / `SECRETS_KEY` lama, lalu nilai `COOKIE_SECRET` / `SECRETS_KEY` di `.env` diubah.
* **Solusi:**
  * Pada versi terbaru, jika `signing-key.json` sebelumnya terenkripsi memakai kunci bawaan dev, server akan otomatis memigrasikannya (re-encrypt) ke `COOKIE_SECRET` / `SECRETS_KEY` baru tanpa kehilangan kunci.
  * Jika sebelumnya terenkripsi memakai kunci kustom lain dan belum ada node produksi yang ter-pairing, hapus kunci lama agar dibuat ulang:
    ```bash
    rm -f DigitalSignage/signage-server/data/signing-key.json
    ```
  * Setelah berjalan di produksi, **jangan mengubah `COOKIE_SECRET` (atau tetapkan `SECRETS_KEY` terpisah yang stabil)** agar `signing-key.json` dan rahasia TOTP tetap bisa didekripsi saat restart.

### E. Sinkronisasi Pembaruan dari GitHub pada Mesin Server Lain
File `.env`, `data/db.json`, `data/signing-key.json`, dan `data/media/*` berada di `.gitignore` sehingga **tidak tertimpa** saat sinkronisasi git:
```bash
cd /path/to/DigitalSignage/signage-server
npm run stop

cd /path/to/DigitalSignage
git pull origin main
# Jika gagal karena file runtime lokal bentrok (mis. nonces.json/sessions.json):
# rm -f signage-server/data/nonces.json signage-server/data/sessions.json
# git fetch origin && git reset --hard origin/main

cd /path/to/DigitalSignage/signage-server
pnpm install --frozen-lockfile   # atau: npm install
pnpm build                       # atau: npm run build
pnpm start                       # atau: npm start
```

### F. Pertanyaan Umum Lainnya
* **Tanya: Mengapa video pada monitor tidak bersuara?**
  * *Solusi*: Kebijakan keamanan browser secara default membisukan audio yang berputar otomatis. Pastikan peramban Chrome dijalankan dengan flag `--autoplay-policy=no-user-gesture-required`. Jika dibuka biasa, cukup klik satu kali di mana saja pada layar monitor untuk mengaktifkan suara.
* **Tanya: Bagaimana jika saya ingin mengganti server atau PIN layar yang sudah tersimpan?**
  * *Solusi*: Tekan tombol **`Ctrl + S`** pada keyboard monitor untuk memunculkan kembali jendela konfigurasi layar.
