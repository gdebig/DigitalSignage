# Platform Digital Signage (Enterprise Multi-Screen System)

Repositori ini memuat sistem digital signage lengkap yang terdiri dari dua komponen utama:
1. [`signage-server`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-server/README.md) &mdash; Backend REST & Realtime WebSocket Fastify + Admin Web CMS (React).
2. [`signage-node`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/README.md) &mdash; Klien pemutar layar (*display player*) otonom berbasis *offline-first* yang berjalan pada peramban Kiosk, desktop, maupun Android.

Keduanya berkomunikasi melalui kontrak protokol kriptografis yang identik ([`PROTOCOL_CONTRACT.md`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-server/docs/PROTOCOL_CONTRACT.md)).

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
* **OS**: Linux (Ubuntu Desktop, Debian, Fedora, Raspberry Pi OS 64-bit), Windows 10/11/IoT Enterprise, atau macOS.
* **Hardware**: Komputer mini / PC Kiosk dengan output HDMI (audio & video ke TV), minimal 2 GB RAM.
* **Perangkat Lunak**: **Node.js LTS** dan **Google Chrome / Chromium**.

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

3. **Kompilasi kode server & CMS**:
   ```bash
   npm run build
   ```
   *Perintah ini akan mengompilasi TypeScript backend dan membuat bundel frontend CMS di dalam folder `apps/cms/dist`.*

4. **Jalankan server produksi**:
   ```bash
   npm start
   ```
   *Server akan aktif dan menampilkan pesan:*
   ```text
   [signage-server] Server listening on http://0.0.0.0:3000
   ```

5. **Akses Dashboard CMS**:
   * Buka peramban di komputer Anda: `http://localhost:3000` (atau `http://<IP_KOMPUTER_SERVER>:3000`).
   * **Login Admin Pertama Kali**:
     * Username: `admin`
     * Password: `Admin123456!`
     * Selesaikan tantangan Captcha anti-bot.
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
4. **Jalankan layanan Web Player**:
   ```bash
   npm start
   ```
   *Web Player akan aktif di port `5174`:*
   ```text
   ➜ Local: http://localhost:5174/
   ➜ Network: http://<IP_KOMPUTER_LAYAR>:5174/
   ```

5. **Buka Tampilan Player di Monitor (Mode Kiosk Otomatis)**:
   * **Ubuntu / Debian / Raspberry Pi OS**:
     ```bash
     google-chrome --kiosk --noerrdialogs --disable-infobars --autoplay-policy=no-user-gesture-required http://localhost:5174/
     # Atau jika memakai chromium:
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
   > [!TIP]
   > Parameter `--autoplay-policy=no-user-gesture-required` menjamin video langsung diputar beserta **suara/audio aktif** sejak detik pertama tanpa perlu klik manual pada monitor.

   > [!NOTE]
   > **Jika ingin menjalankan versi Desktop Shell Tauri (`pnpm tauri dev`):**
   > Pastikan compiler Rust & Cargo telah terpasang. Jika pada mesin baru muncul error `failed to run 'cargo metadata' (os error 2)`, jalankan skrip otomatis:
   > ```bash
   > cd signage-node && ./install-tauri-prereqs.sh && source "$HOME/.cargo/env"
   > ```
   > Atau cukup gunakan perintah `npm start` di atas yang **bebas dependensi Rust** (*Zero-Rust mode*) untuk display node produksi.

---

### LANGKAH 4: Memasangkan Layar (Pairing Display)

1. Pada layar monitor yang baru dibuka (`http://localhost:5174`), akan muncul jendela formulir **Setup Layar Signage**:
   * **URL Server CMS**: Masukkan alamat server, misalnya `http://192.168.1.100:3000`.
   * **Nama Layar Monitor**: Beri nama pengenal, misalnya `Layar-Lobby-Utama`.
   * **PIN Keamanan**: Masukkan 6 digit angka (misalnya: `123456`) untuk proteksi lokal.
   * Klik tombol **Mulai Pasangkan Layar**.
2. Layar monitor akan menampilkan **6 digit Kode Pairing** (misal: `ABC-XYZ`).
3. Buka CMS Server di browser Anda (`http://<IP_SERVER>:3000`), klik menu **Kelompok & Layar** &rarr; **Pasangkan Layar Baru**.
4. Masukkan 6 digit kode pairing tersebut, lalu konfirmasi.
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

## 7. Panduan Pemecahan Masalah (Troubleshooting Sederhana)

* **Tanya: Mengapa saat membuka `http://<IP_SERVER>:3000` dari komputer lain halamannya tidak bisa dibuka?**
  * *Solusi*: Pastikan server dan komputer lain berada pada satu jaringan Wi-Fi / LAN yang sama. Periksa apakah firewall server memblokir port 3000 (`sudo ufw allow 3000/tcp`).
* **Tanya: Mengapa video pada monitor tidak bersuara?**
  * *Solusi*: Kebijakan keamanan browser secara default membisukan audio yang berputar otomatis. Pastikan peramban Chrome dijalankan dengan flag `--autoplay-policy=no-user-gesture-required`. Jika dibuka biasa, cukup klik satu kali di mana saja pada layar monitor untuk mengaktifkan suara.
* **Tanya: Bagaimana jika saya ingin mengganti server atau PIN layar yang sudah tersimpan?**
  * *Solusi*: Tekan tombol **`Ctrl + S`** pada keyboard monitor untuk memunculkan kembali jendela konfigurasi layar.
