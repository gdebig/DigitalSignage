# Platform Digital Signage (Enterprise Multi-Screen System)

Repositori ini memuat sistem digital signage lengkap yang terdiri dari dua komponen utama:
1. [`signage-server`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-server/README.md) &mdash; Backend REST & Realtime WebSocket Fastify + Admin Web CMS (React).
2. [`signage-node`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/README.md) &mdash; Klien pemutar layar (*display player*) otonom berbasis *offline-first* yang berjalan pada peramban Kiosk, desktop, maupun Android.

Keduanya berkomunikasi melalui kontrak protokol kriptografis yang identik ([`PROTOCOL_CONTRACT.md`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-server/docs/PROTOCOL_CONTRACT.md)).

---

## 1. Persyaratan Sistem & Dependensi Dasar

Sebelum menginstal atau menjalankan aplikasi, pastikan mesin Anda memenuhi kriteria berikut:

| Kebutuhan | Versi Rekomendasi | Keterangan |
| :--- | :--- | :--- |
| **Node.js** | `>= 20.x LTS` atau `22.x LTS` | Runtime JavaScript backend dan frontend. |
| **npm** | Bawaan Node.js (`npm -v`) | Manajer paket standar untuk menjalankan skrip. |
| **pnpm** (Opsional) | `pnpm` v9 / v10 / v12 | Rekomendasi monorepo (`npm install -g pnpm`). |
| **OS Dukungan** | Linux (Ubuntu, Debian, Fedora, Raspberry Pi OS), Windows 10/11, macOS | Multiplatform. |

---

## 2. Panduan Instalasi Dependensi Menggunakan `npm` / `pnpm`

### A. Menginstal Dependensi `signage-server`
Buka terminal dan jalankan:
```bash
cd signage-server

# Jika menggunakan npm (gunakan parameter legacy-peer-deps jika diperlukan):
npm install

# ATAU jika menggunakan pnpm:
pnpm install
```

### B. Menginstal Dependensi `signage-node`
Buka terminal dan jalankan:
```bash
cd signage-node

# Jika menggunakan npm:
npm install

# ATAU jika menggunakan pnpm:
pnpm install
```

---

## 3. Menjalankan Aplikasi Menggunakan Perintah `npm`

Kedua aplikasi telah dikonfigurasi dengan skrip standar yang dapat dijalankan secara langsung menggunakan `npm`:

### A. Menjalankan `signage-server` (Backend & CMS)

1. **Build Produksi Terlebih Dahulu**:
   ```bash
   cd signage-server
   npm run build
   ```
2. **Menjalankan Server**:
   ```bash
   cd signage-server
   npm start
   ```
   * *Server Fastify & CMS akan berjalan dan siap diakses di:* `http://localhost:3000` (atau `http://<IP_KOMPUTER>:3000`).
   * *Halaman Admin CMS dapat dibuka langsung melalui browser di alamat tersebut.*

3. **Menjalankan Mode Pengembangan (Hot Reload CMS)**:
   ```bash
   cd signage-server
   npm run start:cms
   ```

### B. Menjalankan `signage-node` (Web Kiosk Player)

1. **Build Player Terlebih Dahulu**:
   ```bash
   cd signage-node
   npm run build
   ```
2. **Menjalankan Web Kiosk Player**:
   ```bash
   cd signage-node
   npm start
   ```
   * *Web player akan berjalan dan siap diakses di:* `http://localhost:5174` (atau `http://<IP_KOMPUTER>:5174`).

---

## 4. Cara Menghentikan Service (Stop Application)

### A. Menghentikan Melalui Terminal Aktif
Jika aplikasi dijalankan di jendela terminal interaktif:
* Tekan kombinasi tombol **`Ctrl + C`**.

### B. Menghentikan Menggunakan Perintah `npm run stop` / Skrip
Tersedia perintah otomatis untuk mematikan proses latar belakang:

1. **Menghentikan `signage-server`**:
   ```bash
   cd signage-server
   npm run stop
   ```
   *Atau secara manual di Linux/macOS:*
   ```bash
   pkill -f 'node apps/server/dist/index.js'
   ```
   *Pada Windows (PowerShell):*
   ```powershell
   Get-Process -Name node | Where-Object {$_.CommandLine -like "*apps/server*"} | Stop-Process
   ```

2. **Menghentikan `signage-node`**:
   ```bash
   cd signage-node
   npm run stop
   ```
   *Atau secara manual di Linux/macOS:*
   ```bash
   pkill -f 'vite --port 5174'
   ```

3. **Mematikan Semua Port Sekaligus**:
   Jika port masih tertahan:
   ```bash
   # Linux / macOS
   npx kill-port 3000 5174
   ```

---

## 5. Persyaratan Jaringan, Port & Dukungan Protokol

Sistem Digital Signage ini menggunakan arsitektur **Outbound-Only** untuk keamanan maksimal pada layar display:

```
┌─────────────────────────────────┐           ┌─────────────────────────────────┐
│     signage-node (Display)      │           │    signage-server (Pusat/CMS)   │
│                                 │           │                                 │
│  Web Kiosk Player               │ ────────> │  Port 3000 (HTTP REST & WS)     │
│  - Port masuk: TIDAK ADA        │ (Outbound)│  - REST: /api/v1/player/*       │
│  - Tahan putus jaringan 72 jam  │           │  - WS:   /ws/player (signage.v1)│
└─────────────────────────────────┘           └─────────────────────────────────┘
```

### Rincian Port & Protokol:
1. **Port Server (`signage-server`)**:
   * **Port 3000 (TCP)**: Port default untuk REST API, antarmuka Web CMS, dan WebSocket.
   * **Dukungan Protokol**:
     * `HTTP/1.1` & `HTTP/2`: Mendukung *HTTP Range Requests* (respons status 206) untuk pengunduhan aset video secara paralel.
     * `WebSocket (RFC 6455)`: Jalur komunikasi real-time untuk heartbeat, notifikasi pergantian manifes, dan perintah jarak jauh bertanda tangan (`cmd.reload`, `cmd.restart`, `cmd.screenshot`). Subprotokol yang digunakan: `signage.v1`.
     * `Server-Sent Events (SSE)`: Jalur fallback otomatis di `/events` jika WebSocket diblokir oleh proxy jaringan.
2. **Port Node Display (`signage-node`)**:
   * **Port 5174 (TCP)**: Port lokal untuk menyajikan antarmuka pemutar Web Player.
   * **Tidak memerlukan port inbound terbuka dari luar**: Node bertindak sebagai *client* yang membuka koneksi keluar ke server. Perintah remote dari server dikirimkan melalui koneksi WebSocket yang telah dibuka sebelumnya oleh node.
3. **Konfigurasi Firewall & NAT**:
   * Pastikan port `3000` pada server dapat dijangkau oleh IP seluruh node display di jaringan lokal (LAN/VLAN).
   * Izinkan koneksi HTTP Upgrade untuk WebSocket pada router / reverse proxy.
   * Pastikan toleransi timeout koneksi WebSocket minimal 60 detik (heartbeat dikirimkan setiap 30 detik).

---

## 6. Alur Operasional Singkat

1. **Jalankan Server**: Masuk ke `signage-server` dan jalankan `npm start`.
2. **Buka CMS**: Buka browser di `http://localhost:3000`, login sebagai Admin, lalu buat *Kelompok Layar* dan unggah video ke *Media Library*.
3. **Jalankan Node**: Masuk ke `signage-node` dan jalankan `npm start`.
4. **Buka Player**: Buka browser layar di `http://localhost:5174`.
5. **Pairing Layar**: Masukkan URL server, beri nama layar, dan masukkan PIN 6-digit. Masukkan 6-digit kode pairing yang muncul ke dalam CMS server.
6. **Penayangan Otomatis**: Layar akan otomatis mengunduh video ke cache offline lokal dan memutar playlist secara mulus.
