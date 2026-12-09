# Panduan Instalasi & Operasional Produksi — Digital Signage (`signage-server` & `signage-node`)

Dokumen ini adalah panduan lengkap **fresh installation** hingga **operasional harian** untuk menjalankan **`signage-server`** (CMS & API) dan **`signage-node`** (pemutar layar Linux kiosk) di lingkungan produksi secara aman, tahan gangguan listrik/jaringan, dan tanpa ketergantungan cloud pihak ketiga.

---

## 1. Ringkasan Arsitektur Produksi

```text
[Admin / Operator CMS] ──HTTPS (TLS 1.3, :443)──▶ [Caddy Reverse Proxy]
                                                          │
[Armada signage-node] ──HTTPS + WSS (TLS 1.3, :443)──────┤
  (outbound-only, CA pin + SAN, X-Sig-Ver: 2)             ▼
                                                  [signage-server (:3000)]
                                                   ├── PostgreSQL 16 (jaringan internal)
                                                   ├── Worker media/alert
                                                   └── Storage media terverifikasi

Di dalam setiap perangkat signage-node:
  [Chromium Kiosk (user: signage-ui)] ──HTTP loopback 127.0.0.1:5174──▶ [apps/host (user: signage)]
    (CSP ketat, profil strict,           (Host/Origin/token per-boot)     ├── Kunci ECDSA P-256 (0600 / TPM 2.0)
     egress diblokir nftables)                                            ├── Cache media SHA-256 + Range
                                                                          ├── Gateway TLS + CA Pinning
                                                                          └── Watchdog systemd + HDMI-CEC
```

**Prinsip penting produksi:**
- **Node outbound-only**: `signage-node` tidak membuka port ke LAN; `apps/host` hanya mengikat `127.0.0.1:5174`.
- **Mode Koneksi Fleksibel (`SECURE_CONNECTION=0` bawaan untuk LAN)**: secara bawaan koneksi `signage-node` ↔ `signage-server` mengizinkan **`http://`** biasa di LAN (dengan `CA_FINGERPRINT` opsional), sementara seluruh autentikasi & integritas konten tetap dilindungi tanda tangan kriptografis **ECDSA P-256 (`X-Sig-Ver: 2`)** dan manifest/perintah **ES256**. Untuk mengaktifkan mode ketat **HTTPS TLS 1.3 + Pinning Root CA**, cukup setel `SECURE_CONNECTION=1` dan isi `CA_FINGERPRINT` (lihat Bagian 5.5).
- **Tahan offline & mati listrik**: seluruh media diunduh ke host dengan verifikasi SHA-256 dan tetap tayang saat server mati.
- **Jangan salin `_unused_archive/` ke produksi**: cukup salin `signage-server/` ke mesin server dan `signage-node/` ke perangkat layar.

---

## 2. Persyaratan Hardware & Jaringan

### 2.1 `signage-server`
| Skala Armada | CPU | RAM | Penyimpanan | Jaringan |
|---|---|---|---|---|
| **Kecil (< 50 layar)** | 2 vCPU x86_64 / ARM64 | 2 GB (disarankan 4 GB) | 40 GB SSD/NVMe | 100 Mbps / 1 Gbps LAN (IP statis) |
| **Menengah (50–250 layar)** | 4 vCPU x86_64 | 4–8 GB | 100–250 GB SSD/NVMe | 1 Gbps LAN (IP statis) |
| **Besar (> 250 layar)** | 8 vCPU x86_64 | 16 GB | 500 GB+ NVMe (RAID-1) | 1 Gbps / 10 Gbps LAN |

- **Disarankan:** UPS untuk server, VLAN manajemen terpisah untuk akses CMS/SSH admin, dan server NTP lokal (atau `chrony` pada host server) agar seluruh armada layar tersinkronisasi waktunya.

### 2.2 `signage-node` (Dua Profil Resmi)
| Aspek | **Profil A — Raspberry Pi (Root Read-Only)** | **Profil B — Mini PC x86_64 (SSD/NVMe)** |
|---|---|---|
| **Perangkat** | Raspberry Pi 4B / Pi 5 (RAM ≥ 2 GB, disarankan 4 GB) | Mini PC x86_64 (Intel N100 / Celeron / i3, RAM ≥ 4 GB) |
| **Penyimpanan** | Kartu microSD industri **High Endurance** ≥ 32 GB (atau SSD USB/NVMe Pi 5) dengan partisi data terpisah (`SIGNAGE_DATA`) + OverlayFS read-only | SSD/NVMe ≥ 64 GB |
| **Output Layar** | HDMI 1080p/4K + dukungan HDMI-CEC bawaan | HDMI/DisplayPort 1080p/4K (+ adaptor USB-CEC opsional bila TV membutuhkan CEC) |
| **Keamanan Fisik** | Enklosur terkunci, boot hanya dari penyimpanan internal | Enklosur terkunci, **kata sandi BIOS/UEFI + Secure Boot**, boot hanya dari SSD internal, **TPM 2.0** (opsional) |
| **Pembaruan OS** | Via `signage-maintenance on` atau image baru | `unattended-upgrades` (keamanan saja) dalam jendela pemeliharaan |

### 2.3 Kebutuhan Port Jaringan
- **Masuk ke `signage-server`:**
  - `443/tcp` (dan `80/tcp` hanya untuk redirect ke HTTPS) dari VLAN signage & VLAN admin.
  - `22/tcp` SSH **hanya** dari subnet admin (bukan VLAN signage).
  - `123/udp` NTP (bila server juga menjadi sumber waktu internal).
  - Port PostgreSQL (`5432`) dan API internal (`3000`) **tidak diekspos** keluar jaringan lokal/internal Docker.
- **Masuk ke `signage-node`:** **0 port terbuka** (seluruh trafik masuk di-`drop` oleh `nftables`; SSH `22/tcp` nonaktif default dan hanya aktif sementara via `signage-maintenance on` maksimal 60 menit).

---

## 3. Persyaratan OS, Environment & Library (Fresh Installation)

### 3.1 Lingkungan `signage-server`
- **OS:** Ubuntu Server 24.04 LTS / 22.04 LTS atau Debian 12 (Bookworm) 64-bit.
- **Mode Docker (Direkomendasikan):**
  - `docker-ce`, `docker-ce-cli`, `containerd.io`, `docker-compose-plugin` (Docker Compose v2)
  - `openssl`, `curl`, `ca-certificates`, `gnupg`, `ufw`, `fail2ban`, `unattended-upgrades`, `chrony`
  - Image kontainer yang dipakai otomatis oleh `compose.yaml`: `node:22-alpine`, `caddy:2-alpine`, `postgres:16-alpine`.
- **Mode Bare-Metal (Alternatif tanpa Docker):**
  - **Node.js 22 LTS** (minimum `>= 20.0.0`), **pnpm 9+** (`corepack enable`)
  - **PostgreSQL 16** (`postgresql-16`, `postgresql-client-16`)
  - **Caddy 2** (`caddy`) untuk terminasi TLS 1.3 & penyajian statis CMS
  - Utilitas: `openssl`, `curl`, `ufw`, `fail2ban`, `unattended-upgrades`, `chrony`, `ffmpeg` (opsional jika membutuhkan transkode/probe media lanjutan)

### 3.2 Lingkungan `signage-node`
- **OS:**
  - Profil A: **Raspberry Pi OS 64-bit** (Bookworm/Trixie) dengan desktop ringan (Wayland `labwc` atau X11 `LXDE/XFCE`).
  - Profil B: **Debian 12** atau **Ubuntu 24.04 LTS** 64-bit dengan desktop ringan (XFCE/LightDM atau labwc).
- **Runtime & Paket Sistem Wajib:**
  - **Node.js 22 LTS** (`node >= 20.0.0`) & **pnpm 9+** (diperlukan saat build awal; saat runtime hanya `node`)
  - **Chromium Browser**: `chromium` (Debian/Raspberry Pi OS) atau `chromium-browser` (Ubuntu)
  - **Keamanan & OS Hardening:** `nftables`, `usbguard`, `polkitd`, `openssl`, `curl`, `ca-certificates`, `chrony`, `unattended-upgrades` (Profil B)
  - **Kendali Daya Layar (HDMI-CEC):** `v4l-utils` (menyediakan `cec-ctl`) dan/atau `cec-utils` (menyediakan `cec-client`)
  - **Tangkapan Layar (opsional untuk `cmd.screenshot`):** `grim` (Wayland) atau `scrot` (X11)
  - **Audit Keamanan:** `lynis` (untuk verifikasi gerbang `SEC-T43` skor ≥ 75)
  - **TPM 2.0 (khusus Profil B, opsional):** `tpm2-tools` (dengan perangkat `/dev/tpmrm0`)

---

## 4. Panduan Instalasi Fresh Production — `signage-server`

### Langkah 1 — Pengerasan OS Host Server
Salin folder `signage-server/` ke `/opt/signage-server` pada mesin server Linux bersih, lalu jalankan skrip hardening host (preview dulu dengan `--dry-run`):

```bash
cd /opt/signage-server/deploy
sudo ./harden-host.sh --admin-subnet 192.168.10.0/24 --dry-run
sudo ./harden-host.sh --admin-subnet 192.168.10.0/24
```
Skrip ini mengonfigurasi SSH key-only (tanpa login root/sandi), firewall (`443/tcp`, `80/tcp`, dan `22/tcp` terbatas ke subnet admin), `fail2ban`, dan `unattended-upgrades`.

### Langkah 2 — Bangun Artefak Produksi CMS & Server
Pastikan Node.js 22 LTS dan pnpm terpasang (di mesin build atau server):

```bash
cd /opt/signage-server
pnpm install --frozen-lockfile
pnpm build
```
Pastikan output menampilkan `[SK0-1 Build Gate] OK — 72 routes verified in ROUTE_ACCESS.` dan bundle CMS terbentuk di `apps/cms/dist/`.

### Langkah 3 — Siapkan Kunci Rilis Ed25519 Luring (Opsional, Direkomendasikan untuk OTA)
Buat pasangan kunci rilis pada **komputer admin luring** (jangan simpan kunci privat di server produksi):

```bash
node /opt/signage-server/scripts/sign-release.mjs --keygen --out-dir ./offline-release-keys
```
- Simpan `release-private.pem` (`0600`) di brankas luring / USB terenkripsi.
- Salin isi `release-public.pem` ke variabel `RELEASE_SIGNING_PUBLIC_KEY` pada server (dan tanam ke konfigurasi `signage-node` saat mengaktifkan updater).

### Langkah 4A — Instalasi Mode Docker Compose (Direkomendasikan)

1. Jalankan installer (otomatis membuat `deploy/.env` `0600` dengan rahasia acak kuat bila belum ada):
   ```bash
   cd /opt/signage-server/deploy
   sudo ./install.sh --mode docker
   ```
2. Sesuaikan `deploy/.env` (izin `0600`):
   - `CMS_ORIGIN=https://<IP-atau-domain-server>` (mis. `https://signage.internal` atau `https://192.168.1.10`)
   - `SECRETS_KEY=<64-hex-acak>` (generate dengan `openssl rand -hex 32` — digunakan mengenkripsi TOTP & kunci penandatangan ES256 saat istirahat)
   - `TRUST_PROXY=172.16.0.0/12` (subnet internal bridge Docker Caddy)
   - `RELEASE_SIGNING_PUBLIC_KEY` (opsional, dari Langkah 3)
   - Catat nilai `ADMIN_INITIAL_PASSWORD` yang dihasilkan installer untuk login pertama.
3. Sesuaikan nama host / alamat pada `deploy/Caddyfile` (default `:443` dengan `tls internal` untuk LAN/on-prem, atau domain ACME untuk domain publik).
4. Ekstrak sidik jari Root CA Caddy dan tulis otomatis ke `deploy/.env`:
   ```bash
   cd /opt/signage-server/deploy
   sudo ./show-ca-fingerprint.sh --write-env /opt/signage-server/deploy/.env
   sudo ./show-ca-fingerprint.sh --raw
   ```
   **Catat 64 karakter hex `ROOT_CA_FINGERPRINT` ini** — nilai ini wajib diberikan ke setiap `signage-node`!
5. Restart stack agar membaca `ROOT_CA_FINGERPRINT` final:
   ```bash
   docker compose -f /opt/signage-server/deploy/compose.yaml up -d --build
   ```

### Langkah 4B — Instalasi Mode Bare-Metal (Alternatif Tanpa Docker)
1. Pasang Node.js 22 LTS, PostgreSQL 16, dan Caddy 2.
2. Buat database & peran audit append-only:
   ```bash
   sudo -u postgres psql -c "CREATE USER signage WITH PASSWORD '<PASSWORD_KUAT>';"
   sudo -u postgres psql -c "CREATE DATABASE signagedb OWNER signage;"
   sudo -u postgres psql -d signagedb -f /opt/signage-server/apps/server/src/db/schema.sql
   sudo -u postgres psql -d signagedb -f /opt/signage-server/deploy/pg-audit-role.sql
   ```
3. Jalankan installer bare-metal:
   ```bash
   cd /opt/signage-server/deploy
   sudo ./install.sh --mode bare-metal --install-dir /opt/signage-server --data-dir /var/lib/signage-server
   ```
4. Lengkapi `/etc/signage/server.env` (`0640`, `root:signage`), isi `DATABASE_URL`, `SECRETS_KEY`, `CMS_ORIGIN`, dan `ROOT_CA_FINGERPRINT` via `./show-ca-fingerprint.sh --write-env /etc/signage/server.env`, lalu:
   ```bash
   sudo systemctl restart signage-server
   sudo systemctl status signage-server
   ```

### Langkah 5 — Verifikasi Server Produksi & Jadwal Backup Terenkripsi
```bash
# 1. Cek kesehatan server (hanya mengembalikan status, timestamp, database + header X-Sig-Ver: 2)
curl -skI https://<SERVER_IP>/healthz
curl -sk  https://<SERVER_IP>/healthz

# 2. Pastikan hanya 80/443 (+ SSH dari subnet admin) yang terbuka keluar
sudo ss -ltnp

# 3. Siapkan kunci enkripsi backup di lokasi aman (0600) & uji backup + dry-run restore
sudo install -d -m 0700 /etc/signage/secrets
sudo openssl rand -hex 32 | sudo tee /etc/signage/secrets/backup.key > /dev/null
sudo chmod 0600 /etc/signage/secrets/backup.key

sudo /opt/signage-server/deploy/backup.sh --encrypt-key-file /etc/signage/secrets/backup.key
sudo /opt/signage-server/deploy/restore.sh --decrypt-key-file /etc/signage/secrets/backup.key --dry-run <file-backup.enc>
```
Jadwalkan `backup.sh --encrypt-key-file /etc/signage/secrets/backup.key` via `cron` / `systemd timer` harian dan salin hasil `.enc` + `.sha256` ke penyimpanan off-site.

---

## 5. Panduan Instalasi Fresh Production — `signage-node`

### Langkah 1 — Instalasi Paket Sistem pada OS Linux Node
Jalankan pada perangkat Raspberry Pi (Profil A) atau Mini PC x86_64 (Profil B):

```bash
sudo apt-get update
sudo apt-get install -y \
  ca-certificates curl gnupg openssl \
  chromium nftables usbguard polkitd chrony \
  v4l-utils cec-utils unattended-upgrades lynis

# Opsional: tangkapan layar (pilih sesuai display server)
sudo apt-get install -y grim    # untuk Wayland (labwc / Raspberry Pi OS)
# sudo apt-get install -y scrot # untuk X11 (XFCE / LightDM)

# Opsional khusus Profil B dengan chip TPM 2.0:
# sudo apt-get install -y tpm2-tools

# Pasang Node.js 22 LTS (via NodeSource atau tarball resmi) & aktifkan pnpm
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo corepack enable
```

### Langkah 2 — Deploy Kode & Build Produksi `signage-node`
Salin folder `signage-node/` ke `/opt/signage/signage-node`:

```bash
sudo mkdir -p /opt/signage
# Salin direktori signage-node ke /opt/signage/signage-node, lalu build:
cd /opt/signage/signage-node
pnpm install --frozen-lockfile
pnpm build
sudo chown -R root:root /opt/signage/signage-node
```
*(Untuk mengurangi ukuran lebih lanjut di perangkat, jalankan `pnpm prune --prod` setelah `pnpm build`.)*

### Langkah 3 — Pasang Layanan, Autostart Kiosk & Hardening OS
Gunakan skrip idempoten `deploy/linux/install-autostart.sh`. Selalu uji dulu dengan `--dry-run`.

> **Pilihan Mode Koneksi (`SECURE_CONNECTION`):**
> - **Default LAN HTTP (`SECURE_CONNECTION=0`)**: cukup berikan `--server-url "http://<SERVER_IP>:3000"` tanpa `--ca-fingerprint`.
> - **Mode Ketat HTTPS + CA Pinning (`SECURE_CONNECTION=1`)**: tambahkan `--secure-connection 1 --server-url "https://<SERVER_IP>" --ca-fingerprint "<64_HEX_ROOT_CA_FINGERPRINT>"`.

#### Untuk **Profil B (Mini PC x86_64 SSD/NVMe)**:
```bash
cd /opt/signage/signage-node/deploy/linux

# Opsi 1 (Default LAN HTTP — SECURE_CONNECTION=0):
sudo ./install-autostart.sh \
  --harden \
  --server-url "http://<SERVER_IP>:3000"

# Opsi 2 (HTTPS + Pinning Root CA — SECURE_CONNECTION=1):
# sudo ./install-autostart.sh \
#   --harden \
#   --secure-connection 1 \
#   --server-url "https://<SERVER_IP>" \
#   --ca-fingerprint "<64_HEX_ROOT_CA_FINGERPRINT>"
```
Tambahan wajib Profil B di BIOS/UEFI:
1. Pasang kata sandi BIOS/UEFI.
2. Aktifkan **Secure Boot**.
3. Kunci urutan boot hanya ke SSD/NVMe internal (matikan boot USB & PXE).

#### Untuk **Profil A (Raspberry Pi — RootFS Read-Only OverlayFS)**:
> **PENTING:** Selalu jalankan uji boot & pairing **sebelum** mengaktifkan `--overlay`, atau aktifkan `--overlay` sebagai langkah **TERAKHIR** setelah memastikan partisi data `SIGNAGE_DATA` terpasang di `/var/lib/signage`.

```bash
cd /opt/signage/signage-node/deploy/linux
# Tahap 1: Pasang layanan, hardening, dan partisi data persisten (tanpa --overlay dulu)
# (Tambahkan --secure-connection 1 dan --ca-fingerprint <64_HEX> bila memakai https://)
sudo ./install-autostart.sh \
  --harden \
  --server-url "http://<SERVER_IP>:3000" \
  --data-partition /dev/mmcblk0p3

# Reboot, lakukan pairing layar & pastikan konten tayang normal!
sudo reboot

# Tahap 2 (TERAKHIR setelah verifikasi): aktifkan rootfs read-only OverlayFS
sudo /opt/signage/signage-node/deploy/linux/install-autostart.sh --overlay
sudo reboot
```

### Langkah 4 — Opsi Zero-Touch Provisioning (`signage-node.json`)
Untuk memasang banyak layar tanpa mengetik di keyboard, buat enrollment token di CMS Admin (`POST /api/v1/provisioning/tokens`) lalu taruh berkas `/etc/signage/signage-node.json` (`0640`, `root:signage`) atau di partisi boot `/boot/firmware/signage-node.json`:

```json
{
  "server_urls": ["http://192.168.1.10:3000"],
  "ca_fingerprint": "",
  "enrollment_token": "<TOKEN_ENROLLMENT_DARI_CMS>",
  "node_name_prefix": "Lobby"
}
```
*(Jika menggunakan `https://192.168.1.10`, isi `"ca_fingerprint"` dengan 64 karakter hex SHA-256 Root CA dari Bagian 5.5.)*
Saat pertama menyala, `apps/host` akan membaca konfigurasi ini, mendaftar ke server otomatis, dan menampilkan kode pairing + QR + sidik jari 4 karakter Base32.

### 5.5 Panduan Mendapatkan Sidik Jari Root CA (`CA_FINGERPRINT`) untuk `signage-node`

Sidik jari Root CA adalah **hash SHA-256 (tepat 64 karakter heksadesimal huruf kecil tanpa titik dua)** dari sertifikat **Root CA** (bukan sertifikat leaf/domain) yang menandatangani sertifikat HTTPS server Anda. Sidik jari ini hanya diperlukan jika `signage-node` terhubung ke `signage-server` melalui **`https://`** (atau saat `SECURE_CONNECTION=1`); untuk **`http://`** di LAN (`SECURE_CONNECTION=0`), kolom ini boleh dikosongkan.

Pilih salah satu metode berikut sesuai cara Anda memasang HTTPS pada `signage-server`:

#### Metode 1 — Skrip Otomatis Bawaan `signage-server` (Paling Mudah untuk Caddy)
Jalankan di mesin `signage-server` (mendukung Docker Compose maupun Caddy bare-metal):
```bash
cd /opt/signage-server/deploy

# Cetak tepat 64 karakter hex siap salin:
sudo ./show-ca-fingerprint.sh --raw

# Sekaligus tulis otomatis ke berkas .env server:
sudo ./show-ca-fingerprint.sh --write-env /opt/signage-server/deploy/.env
```

#### Metode 2 — Manual dari Kontainer Docker Compose Caddy (`proxy`)
Jika Caddy berjalan via `deploy/compose.yaml`:
```bash
docker compose -f /opt/signage-server/deploy/compose.yaml exec -T proxy \
  openssl x509 -noout -fingerprint -sha256 -in /data/caddy/pki/authorities/local/root.crt \
  | sed 's/^.*=//' | tr -d ':\r\n ' | tr '[:upper:]' '[:lower:]'
```

#### Metode 3 — Manual dari Caddy Bare-Metal (systemd)
```bash
sudo openssl x509 -noout -fingerprint -sha256 \
  -in /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt \
  | sed 's/^.*=//' | tr -d ':\r\n ' | tr '[:upper:]' '[:lower:]'
```

#### Metode 4 — Dari Berkas Sertifikat Root CA / Self-Signed Sendiri (OpenSSL / Enterprise CA / Nginx)
Jika Anda menggunakan CA internal perusahaan (`.crt` / `.pem`) atau sertifikat self-signed sendiri:
```bash
# Bisa pakai skrip bawaan:
/opt/signage-server/deploy/show-ca-fingerprint.sh --cert /path/ke/root-ca.crt --raw

# Atau langsung dengan openssl:
openssl x509 -noout -fingerprint -sha256 -in /path/ke/root-ca.crt \
  | sed 's/^.*=//' | tr -d ':\r\n ' | tr '[:upper:]' '[:lower:]'
```
> **Penting:** Pastikan berkas yang di-hash adalah **Root CA** (sertifikat paling atas yang *self-signed*, `Issuer == Subject`), **bukan** sertifikat leaf server, karena `verifyPinnedTlsChain()` memverifikasi rantai `leaf → intermediate → root` lalu mencocokkan SHA-256 sertifikat root-nya. (Jika sertifikat server adalah *self-signed* tunggal tanpa CA terpisah, maka sertifikat tersebut sekaligus menjadi Root CA-nya.)

#### Metode 5 — Mengambil Langsung dari Server HTTPS yang Sedang Berjalan (dari Jaringan Admin)
Jika Anda tidak sedang login ke mesin server, ambil seluruh rantai sertifikat yang dikirim server lalu hitung SHA-256 sertifikat terakhir (Root CA):
```bash
# 1. Unduh seluruh rantai sertifikat dari port 443 server:
openssl s_client -showcerts -connect <SERVER_IP>:443 -servername <HOST_ATAU_IP> </dev/null 2>/dev/null \
  | awk '/BEGIN CERTIFICATE/{i++; f=sprintf("/tmp/chain-%02d.crt", i)} f{print > f} /END CERTIFICATE/{close(f); f=""}'

# 2. Lihat sertifikat terakhir (Root CA) & hitung SHA-256 64-hex:
LAST_CERT="$(ls /tmp/chain-*.crt | sort | tail -n 1)"
openssl x509 -noout -subject -issuer -in "$LAST_CERT"
openssl x509 -noout -fingerprint -sha256 -in "$LAST_CERT" \
  | sed 's/^.*=//' | tr -d ':\r\n ' | tr '[:upper:]' '[:lower:]'
rm -f /tmp/chain-*.crt
```
*(Untuk Let's Encrypt / ACME publik, Root CA adalah `ISRG Root X1` — pastikan Anda mengecek `subject` & `issuer` bernilai sama.)*

#### Cara Memasukkan `CA_FINGERPRINT` ke `signage-node`
Setelah memperoleh 64 karakter hex (contoh format valid: `a3f1...9c04`, tepat 64 karakter `[0-9a-f]`; catatan: UI setup juga menerima format bertitik dua `A3:F1:...` atau awalan `sha256:` dan akan menormalisasinya otomatis):
1. **Via Installer CLI:**
   ```bash
   sudo ./install-autostart.sh --harden --secure-connection 1 \
     --server-url "https://<SERVER_IP>" --ca-fingerprint "<64_HEX>"
   ```
2. **Via `/etc/signage/node.env`:**
   ```ini
   SECURE_CONNECTION=1
   SERVER_URL=https://192.168.1.10
   CA_FINGERPRINT=<64_HEX>
   ```
   Lalu jalankan `sudo systemctl restart signage-node`.
3. **Via UI Setup Layar (`Ctrl+S`):** masukkan URL `https://...` dan tempel 64 karakter hex pada kolom **Sidik Jari Root CA**.
4. **Via Zero-Touch `/etc/signage/signage-node.json`:** isi field `"ca_fingerprint": "<64_HEX>"`.

#### Verifikasi Format Cepat
```bash
printf '%s' "<64_HEX>" | grep -Eq '^[0-9a-fA-F]{64}$' && echo "FORMAT VALID (64 HEX)" || echo "FORMAT TIDAK VALID"
```

### Langkah 5 — Verifikasi Keamanan & Kesehatan Node
```bash
# 1. Pastikan layanan signage-node sehat & skor sandbox systemd <= 2.5 (target: ~1.0)
sudo systemctl status signage-node
systemd-analyze security signage-node.service

# 2. Pastikan HANYA 127.0.0.1:5174 yang mendengarkan (0 port terbuka ke LAN)
sudo ss -ltnp

# 3. Cek kesehatan Host API lokal
curl -s http://127.0.0.1:5174/__health

# 4. Pastikan USBGuard aktif & menolak flashdisk/USB Ethernet
sudo usbguard list-rules

# 5. Jalankan audit OS Lynis (target indeks >= 75, 0 temuan kritikal)
sudo lynis audit system
```

---

## 6. Panduan Penggunaan — `signage-server` (CMS Admin)

### 6.1 Login Pertama, Ganti Sandi & Aktifkan MFA (TOTP)
1. Buka peramban pada jaringan admin ke `https://<SERVER_IP>/` (impor Root CA internal Caddy pada peramban admin bila memakai `tls internal`).
2. Masuk menggunakan `admin` dan `ADMIN_INITIAL_PASSWORD` dari `.env`.
3. **Wajib segera ganti kata sandi** (minimal 12 karakter, tidak boleh kata sandi umum atau sama dengan username).
4. **Aktifkan MFA (TOTP)** untuk seluruh akun Admin (`POST /api/v1/auth/mfa/setup` → pindai QR di aplikasi authenticator → konfirmasi di `POST /api/v1/auth/mfa/verify`). **Simpan 10 kode pemulihan (recovery codes)** di tempat aman; tiap kode hanya berlaku sekali pakai.
5. Catatan sesi: sesi kedaluwarsa mutlak dalam **8 jam**, idle timeout **15 menit** untuk Admin (30 menit untuk non-Admin). Gunakan `Logout All` (`POST /api/v1/auth/logout-all`) bila perangkat admin hilang/berpindah tangan.

### 6.2 Manajemen Pengguna & Hak Akses (RBAC)
Buat akun operasional terpisah agar tidak selalu memakai akun Admin:
- **`admin`**: kendali penuh (manajemen pengguna, pairing/unpair, perintah berdampak `reset`/`migrate`/`reboot`/`update`, rotasi kunci & token, audit & alert keamanan, rilis update).
- **`contributor`**: mengelola media, playlist, jadwal, serta perintah non-destruktif (`reload`, `freeze`, `screenshot`) terbatas pada `allowed_groups` miliknya.
- **`viewer`**: hanya melihat status layar, playlist, dan laporan (read-only).

### 6.3 Memasangkan (Pairing) Layar Baru
1. Nyalakan perangkat `signage-node`. Layar akan menampilkan **Kode Pairing**, **QR Code**, dan **Sidik Jari Kunci Perangkat (4 karakter Base32, mis. `K7Q2`)**.
2. Di CMS Admin, buat/pilih entri **Screen** (nama, orientasi `landscape`/`portrait`, timezone mis. `Asia/Jakarta`, grup).
3. Klik **Pair Device**, masukkan kode pairing. CMS akan menampilkan sidik jari kunci dari server (`GET /api/v1/pairing/:code/fingerprint`).
4. **Cocokkan 4 karakter sidik jari di CMS dengan yang tampil fisik di layar TV** (`SC-17`). Jika persis sama, klik **Pasangkan** — jika berbeda, batalkan karena indikasi MITM!
5. Dalam beberapa detik, layar otomatis menyimpan kunci penandatangan server, mengunduh manifest bertanda tangan ES256, dan mulai menayangkan konten.

### 6.4 Mengelola Media, Playlist, Jadwal & Kebijakan Layar
1. **Unggah Media:** Unggah gambar (`JPEG`/`PNG`/`WebP`) atau video (`MP4`/`WebM`). Server memvalidasi *magic bytes* (berkas SVG/HTML/eksekutabel yang menyamar ditolak `415`) dan menghitung SHA-256 otomatis.
2. **Buat Playlist & Atur Jadwal:**
   - Susun urutan item, durasi (detik untuk gambar), dan prioritas.
   - Atur **masa berlaku** (`valid_from` / `valid_to`, ISO-8601) untuk konten kampanye/promo berbatas waktu.
   - Atur **jadwal berulang** (`schedule`: `rrule`, `start`, `end` mengikuti timezone layar).
3. **Atur Kebijakan Layar (`policy`):**
   - **Profil Konten:** bawaan **`strict`** (hanya media lokal/HLS terverifikasi; konten web/YouTube nonaktif). Hanya aktifkan `web-enabled` + `domain_allowlist` HTTPS secara eksplisit pada layar yang benar-benar membutuhkannya.
   - **Jadwal Daya Layar HDMI-CEC (`policy.power`):** tetapkan jam nyala/mati (`windows: [{ days: ["MO","TU","WE","TH","FR"], on: "07:00", off: "21:00" }]`, `tz: "Asia/Jakarta"`).
   - **Privasi Tangkapan Layar (`policy.screenshots`):** setel `false` pada layar di ruang sensitif agar perintah `cmd.screenshot` selalu ditolak oleh node.
4. **Publikasi:** Klik **Publish** pada layar/grup. Server menandatangani manifest dengan `serial` monoton baru dan mendorong notifikasi `manifest.changed` via WebSocket (node langsung mengunduh aset & beralih atomik setelah seluruh aset lolos SHA-256).

### 6.5 Monitoring, Perintah Jarak Jauh & Audit Keamanan
- **Dashboard Layar:** pantau status (`online`, `degraded`, `offline`), versi manifest aktif, `now_playing`, ruang disk kosong, CPU/RAM/suhu, dan `error_count`.
- **Perintah Jarak Jauh Bertanda Tangan:**
  - `Reload` (tarik ulang manifest), `Restart` (muat ulang pemutar), `Freeze/Unfreeze` (bekukan tampilan), `Screenshot` (ambil tangkapan layar JPEG ≤ 2 MiB), `Power On/Standby` (HDMI-CEC).
  - Khusus Admin: `Migrate` (pindahkan layar ke server baru dengan `ca_fingerprint` baru), `Reset` (hapus identitas & media lokal), `Rotate Token` (rotasi token perangkat dengan masa tenggang 10 menit).
- **Verifikasi Integritas Audit & Peringatan:**
  - Cek rantai hash log audit secara berkala: `GET /api/v1/audit/verify` (harus mengembalikan `ok: true`).
  - Pantau peringatan keamanan (`brute_force_login`, `admin_new_ip`, `replay_detected`, `audit_chain_tampered`): `GET /api/v1/security/alerts`.

---

## 7. Panduan Penggunaan & Pemeliharaan — `signage-node`

### 7.1 Operasi Normal (Tanpa Interaksi)
- Begitu listrik dinyalakan, sistem boot langsung ke Chromium kiosk layar penuh tanpa dialog *"Restore pages"*, memutar video otomatis, dan menjaga layanan tetap hidup via `WatchdogSec=60`.
- Bila jaringan/server putus, layar tetap menayangkan konten dari cache host secara normal.
- Bila seluruh item gagal/playlist kosong, layar otomatis menampilkan `fallback.html` (tidak pernah layar hitam/putih kosong).

### 7.2 Mengakses Pengaturan Lokal di Layar (`Ctrl+S`)
1. Teknisi mencolokkan keyboard USB ke perangkat (diizinkan oleh USBGuard sebagai HID keyboard; flashdisk & adaptor USB-LAN otomatis ditolak).
2. Tekan **`Ctrl+S`**.
   - Pada layar yang sudah `PAIRED`, layar **hanya menampilkan prompt PIN keamanan** (formulir pengaturan tidak dirender sebelum PIN benar).
   - 5× PIN salah → layar terkunci **5 menit** (lalu 15 → 60 menit) dan tetap terkunci meski kabel listrik dicabut (`clock_anchor`).
3. Setelah PIN valid, teknisi dapat memeriksa sidik jari kunci, mengganti server (butuh centang konfirmasi ganda), atau memilih **Hapus Identitas & Pair Ulang**.
4. **Cabut keyboard USB** setelah selesai dan pastikan layar kembali ke mode tayang penuh.

### 7.3 Mode Pemeliharaan Lapangan (`signage-maintenance`)
SSH nonaktif secara default pada `signage-node`. Bila teknisi perlu masuk via SSH dari subnet admin:
```bash
sudo signage-maintenance on      # Membuka SSH 22/tcp (otomatis mati dalam 60 menit)
sudo signage-maintenance status  # Memeriksa sisa waktu mode pemeliharaan
sudo signage-maintenance off     # Wajib dijalankan segera setelah pemeliharaan selesai!
```

### 7.4 Rilis Pembaruan OTA Terverifikasi Luring (`SK2-1` + `SN2-1`)
1. Di komputer admin luring (pemegang `release-private.pem`), tandatangani paket rilis baru:
   ```bash
   node scripts/sign-release.mjs \
     --key ./offline-release-keys/release-private.pem \
     --artifact ./signage-node-2.1.0-linux-arm64.tar.gz \
     --platform linux-arm64 --channel stable \
     --version 2.1.0 --min-version 1.5.0 \
     --notes "Pembaruan keamanan v2.1.0" \
     --out ./release-2.1.0.json
   ```
2. Unggah `./release-2.1.0.json` ke `POST /api/v1/releases` dengan sesi Admin (server memverifikasi tanda tangan menggunakan `RELEASE_SIGNING_PUBLIC_KEY` tanpa pernah memegang kunci privat).
3. `signage-node` memeriksa umpan tiap 6 jam (ber-jitter), memverifikasi tanda tangan terhadap kunci publik yang **tertanam di node**, memeriksa `min_version`, menunggu **jendela pemeliharaan**, memasang atomik ke `releases/<ver>` + menukar symlink `current`, dan otomatis **rollback** ke versi sebelumnya + mengirim event `update_rollback` bila gagal menyala 3× berturut-turut.

### 7.5 Prosedur Keamanan Berkala & Darurat
- **Rotasi Token Perangkat (tiap 90 hari):** panggil `POST /api/v1/screens/:id/rotate-token` dari CMS Admin — node menerima `cmd.token.rotate` bertanda tangan dan berpindah mulus tanpa downtime.
- **Rotasi Kunci Penandatangan Manifest Server (berkala, tumpang-tindih 30 hari):**
  1. Tahap 1: `POST /api/v1/keys/rotate` `{ "action": "stage" }` → kunci baru diumumkan di `manifest.keys` sambil tetap ditandatangani kunci lama agar seluruh node (termasuk yang sempat offline) mem-pin kunci baru.
  2. Setelah ≥ 30 hari (seluruh node telah sinkron): `POST /api/v1/keys/rotate` `{ "action": "promote" }` → kunci baru mulai aktif menandatangani manifest.
- **Darurat — Perangkat Node Hilang/Dicuri:** segera jalankan **Unpair / Cabut** di CMS (`POST /api/v1/screens/:id/unpair`). Koneksi WS perangkat langsung ditutup dalam ≤ 2 detik (`bye{revoked}`) dan seluruh token lama langsung ditolak `401`.
- **Darurat — Kompromi Kunci Penandatangan Server:** jalankan `POST /api/v1/keys/rotate` `{ "action": "compromise" }` untuk mencabut kunci lama seketika dan menerbitkan kunci baru (perangkat yang belum mem-pin kunci baru perlu dipasangkan ulang secara aman).
