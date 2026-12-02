# PRD — Aplikasi Node (Layar) Digital Signage

Turunan SDD v2.1.0. Versi: **2.1** (revisi dari draft 1.0). Perubahan: fokus autoplay/auto-join dan ketahanan galat; profil perangkat A/B.

## 1. Tujuan dan konteks
Aplikasi di setiap layar (monitor 46", 16:9, sebagian 4K) yang menayangkan konten dari server on-premise dan **tetap tayang tanpa server/jaringan**. Satu LAN, server diakses lewat IP tetap dengan sertifikat CA internal. **Sasaran utama rilis ini:** setelah restart (shutdown normal atau mati listrik) node menayangkan konten sendiri tanpa campur tangan dan bergabung kembali ke server secara otomatis, serta tahan terhadap galat yang umum terjadi di lapangan.

## 2. Perangkat sasaran
| Platform | Status rilis ini | Catatan |
|---|---|---|
| **Profil A**: Raspberry Pi 4/5, Raspberry Pi OS 64-bit, SD industrial atau SSD USB | **Ya (prioritas)** | node-host + Chromium kiosk; root read-only (overlay) + partisi `SIGNAGE_DATA`; CEC bawaan |
| **Profil B**: mini PC x86-64, Ubuntu 22.04/24.04 atau Debian 12, SSD | **Ya (prioritas)** | node-host + Chromium kiosk; RTC bawaan; CEC memerlukan adaptor USB-CEC |
| Windows 10/11 (Tauri), Android 10+ (Kotlin), macOS | Ditunda | kode dipertahankan, tidak dikembangkan (DEC-004) |
| Browser/PWA | Cadangan/pengembangan | UI yang sama dimuat host |
| iOS, Android box | Tidak | |
Layar tanpa sentuh; audio via HDMI; penyimpanan lokal ≥ 64 GB untuk 4K.

## 3. Pengguna
Teknisi (instalasi, provisioning), Admin (CMS: pairing, perintah, jadwal), pengamat layar.

## 4. Kebutuhan fungsional
Status: ✅ ada di kode · ◐ sebagian · ❌ belum. Kolom "Tugas" menunjuk `IMPLEMENTATION_PLAN.md`.

| ID | Kebutuhan | Status | Tugas |
|---|---|---|---|
| AN-01 | Setup boot pertama: alamat server, sidik jari CA, nama node, PIN keluar | ◐ (form web ada) | N1-8 |
| AN-02 | Pairing dengan kode/QR (kode 8 karakter, kontrak §6) | ✅ | S1-5 (server) |
| AN-03 | Heartbeat periodik; sambung ulang WS→SSE→polling | ◐ (tanpa SSE; backoff 10 dtk) | N0-4 |
| AN-04 | Sinkronisasi manifest + aset (ETag, Range, SHA-256), aktivasi atomik | ◐ (tanpa Range/.part) | N1-3, N1-4 |
| AN-05 | Tayangan otonom saat server/jaringan terputus | ✅ (logika) | — |
| AN-06 | Tipe konten: gambar, video 4K, animasi, web, YouTube, HLS, widget, dokumen | ◐ (diverifikasi sebagian) | — |
| AN-07 | Penguncian layar, overlay PIN | ◐ | — |
| AN-08 | Perintah bertanda tangan: reload, restart, screenshot, logs, check, rename, reset, migrate, freeze, **power** | ◐ | N2-3 |
| AN-09 | Pembaruan aplikasi bertanda tangan + rollback otomatis (Linux: paket/tarball + unit pasca-update) | ❌ | N2-2 |
| AN-10 | Diagnostik lokal, log berputar 50 MB | ◐ | N1-7 |
| AN-11 | Pulih otomatis setelah crash/daya mati | ❌ | N0-5, N0-6, N1-6 |
| AN-12 | Melaporkan mode, versi, `capabilities` | ◐ (nilai tetap) | N1-7 |
| AN-13 | Provisioning: `install-autostart.sh`, `node.env`, `signage-node.json` | ❌ | N0-5, N1-8 |
| AN-14 | Audio sesuai volume kebijakan; satu sumber audio aktif | ◐ | — |
| **AN-15** | **Autostart Linux kiosk**: unit systemd `Restart=always`, gelung peluncur peramban, autologin, pembersih flag crash peramban, `--autoplay-policy` | ❌ | N0-5, N0-6 |
| **AN-16** | **Identitas persisten & tidak dihapus otomatis** (kontrak §10); cermin `identity.json` | ❌ (kode menghapus pada 401) | N0-3, N1-1 |
| **AN-17** | **Jam andal**: `/healthz` bootstrap, retry `clock_skew`, `clock_anchor` persist | ❌ | N0-2 |
| **AN-18** | **Aset di sistem berkas**, unduhan resumable per potongan, verifikasi SHA-256 di host | ❌ (IndexedDB) | N1-2, N1-3 |
| **AN-19** | **Verifikasi tanda tangan nyata** di semua mode + pin kunci server | ❌ (`return true` di browser) | N1-5 |
| **AN-20** | **Ketahanan galat** sesuai matriks (ARCHITECTURE §7): cadangan `fallback.html`, lewati item rusak ≤2 dtk | ❌ | N0-8, N1-6 |
| **AN-21** | **Watchdog**: denyut render `/__alive`, `sd_notify`, `running.lock`, restart bertingkat | ❌ | N1-6 |
| **AN-22** | **First boot**: layar pairing otomatis, tayang begitu aset pertama lengkap | ◐ | N1-8 |
| **AN-23** | **Root read-only** (profil A): identitas dan aset hanya di `SIGNAGE_DATA` | ❌ | N1-9 |
| **AN-24** | **Kontrol daya layar HDMI-CEC** terjadwal dari CMS (`cmd.power`) | ❌ | N2-3 |
| **AN-25** | **Telemetri nyata**: ruang disk, CPU, memori, suhu, `error_count`, screenshot sungguhan, antrean event persisten di berkas | ❌ (stub) | N1-7 |
| **AN-26** | **Jadwal tayang** (RRULE, masa berlaku) dari manifest | ◐ (engine ada; server belum mengirim) | N2-1 |

## 5. Kebutuhan non-fungsional
- **Keamanan**: outbound-only ke jaringan (loopback host diizinkan); pin CA; tanda tangan manifest/perintah diverifikasi; kunci tidak berada di JS halaman; PIN hanya verifier; layar dianggap tidak aman secara fisik.
- **Ketahanan**: tidak ada satu galat tunggal (jaringan, server, jam, disk penuh, berkas rusak, media rusak, peramban membeku) yang membuat layar kosong tanpa sebab yang disengaja; berkas kritis ditulis atomik.
- **Kinerja**: video 4K lancar pada perangkat yang lolos MediaCapabilities; unduhan memakai memori ≈ satu potongan (≤ 8 MiB).
- **Pemulihan**: peramban restart ≤ 10 dtk; host ≤ 5 dtk; boot-ke-tayang ≤ 60 dtk.
- **Skalabilitas boot massal**: 50 node menyala bersamaan tidak menimbulkan lonjakan koneksi (jitter awal 0–15 dtk, backoff berjitter).
- Antrean event offline 1000 entri (berkas JSONL); GC aset 24 jam; ruang bebas ≥ 10% atau 5 GB.

## 6. Kriteria penerimaan
Dari PRD 1.0: (1) daya hidup tanpa jaringan → tayang ≤ 60 dtk; (2) jaringan putus 72 jam tanpa layar kosong; (3) server menandai offline ≤ 2 menit; (4) manifest tanda tangan salah ditolak; (5) overlay PIN dan kunci 5 menit; (6) pembaruan gagal → rollback; (7) 4K dengan audio HDMI; (8) prosedur penyiapan layar lulus.

**Tambahan v2.1 (lihat `TESTING.md`, uji T-xx):**
- **K-1** Setelah `kill -9` seluruh proses dan setelah cabut daya 3× berturut-turut, tiap boot menayangkan konten ≤ 60 dtk dan `identity.json` utuh (T-21).
- **K-2** Jam sistem +1 jam: node terhubung tanpa kehilangan identitas (T-18).
- **K-3** Server memulai dengan DB kosong: node memutar cache dan tidak menghapus identitas; pair ulang manual berhasil (T-20).
- **K-4** Reboot cepat saat soket lama masih tercatat: perintah tetap sampai (T-22).
- **K-5** 50 node dinyalakan bersamaan: koneksi tersebar ≥ 15 dtk (T-23).
- **K-6** Unduhan 93 MB terputus 60% + daya mati → lanjut dari `.part`, hash cocok (T-24).
- **K-7** Manifest diubah satu bit ditolak; manifest aktif tetap tayang (T-25).
- **K-8** Profil peramban dihapus: identitas dan aset pulih dari host (T-26).
- **K-9** Tidak ada listener selain `127.0.0.1` (T-27).
- **K-10** Lulus pada profil A (dengan root read-only) dan B.

## 7. Di luar lingkup
MDM, sentuh/interaktif, iOS, multi-zona/overlay (satu zona per layar), multi-organisasi, DNS publik, video wall tersinkron.

## 8. Risiko utama
Raspberry Pi tanpa RTC (jam salah saat boot) → ditangani AN-17; korupsi SD akibat mati listrik → root read-only + penulisan atomik; kodek/GPU Chromium berbeda per perangkat (uji nyata, flag per profil); CEC bergantung model TV (uji model TV); PostgreSQL server belum diimplementasikan (bagian server).

## 9. Kebutuhan keamanan (v2.1 PRD)
| ID | Kebutuhan | Status | Tugas |
|---|---|---|---|
| AN-27 | Setup/pergantian server/keluar kiosk wajib PIN; penguncian persisten | ❌ | SN0-1, SN1-9 |
| AN-28 | Hanya `https://` dengan pin CA + SAN; tanpa TOFU | ❌ | SN0-2, SN1-8 |
| AN-29 | Tanpa listener selain loopback; firewall masuk drop; egress per-UID | ❌ | SN0-3, SN1-6 |
| AN-30 | Verifikasi tanda tangan nyata; `serial`, audiens, kedaluwarsa, `command_id` | ❌ | SN1-3 |
| AN-31 | Kunci/token hanya di host (`0600`), tidak di JS halaman | ❌ | SN1-4 |
| AN-32 | Host API terlindungi; CSP; iframe sandbox; profil konten `strict` | ❌ | SN1-1, SN1-2 |
| AN-33 | Kebijakan Chromium terkelola; kiosk escape tertutup | ❌ | SN1-5 |
| AN-34 | Hardening OS (user, usbguard, SSH pemeliharaan) + sandbox systemd | ❌ | SN1-6, SN1-7 |
| AN-35 | Protokol v1.2 sisi klien (tanda tangan v2, rotasi token, sidik jari pairing) | ❌ | SN1-9 |
| AN-36 | Log aman; screenshot terkontrol | ◐ | SN1-10 |
| AN-37 | Updater terverifikasi (minisign, anti-downgrade, rollback) | ❌ (nonaktif) | SN2-1 |
**Kriteria penerimaan keamanan:** KN-1 SEC-T30..T32 lulus (K0); KN-2 SEC-T30..T44 lulus pada profil A dan B, `lynis` ≥ 75, `systemd-analyze security` ≤ 2.5 (K1); KN-3 pentest fisik tanpa temuan High (K2).
