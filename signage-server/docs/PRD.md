# PRD — Server Platform Digital Signage

Turunan SDD Server. Versi: draft 1.0.

## 1. Tujuan dan konteks
Menyediakan CMS dan backend untuk mengelola konten dan layar signage secara on-premise. Satu organisasi, satu LAN, 10–15 layar (46", 16:9, sebagian 4K), diakses lewat IP tetap. Layar harus tetap tayang sendiri saat server mati.

## 2. Pengguna dan peran
| Peran | Kemampuan |
|---|---|
| Admin | Semua: layar, grup, pengguna, peran, pengaturan, siaran darurat, reset PIN, persetujuan konten, audit, pencadangan |
| Media Kontributor | Unggah media, susun playlist, ajukan perubahan; layar kritis menunggu persetujuan Admin |
| User | Hanya lihat status layar, media, pratinjau playlist |
| Teknisi | Menginstal server dan menyiapkan layar mengikuti prosedur (bukan peran aplikasi) |

Akun dibuat dan di-reset Admin. Tanpa SMTP, SSO, atau pendaftaran mandiri.

## 3. Kebutuhan fungsional (ID baru `SRV-*`, rujuk SDD)
| ID | Kebutuhan | SDD |
|---|---|---|
| SRV-01 | Login lokal (Argon2id), MFA TOTP (wajib Admin), sesi aman, CSRF | 6.1 |
| SRV-02 | CRUD pengguna, peran, izin per grup layar; semua tindakan masuk audit | 5.1, 6.1 |
| SRV-03 | Registrasi node, pairing dengan kode/QR, pencabutan token per layar | 3.5 |
| SRV-04 | Kelola layar dan grup (otomatis dari awalan nama node + manual); nama node dari Setup | 5.1 |
| SRV-05 | Media library: unggah bertahap (tus), hash SHA-256, pindai clamscan, cek tipe isi, thumbnail | 6.2 |
| SRV-06 | Tipe konten: gambar, video hingga 4K, animasi (Lottie/SVG/WebP/APNG/WebM alpha, HTML5 sandbox), web Live/Snapshot, YouTube, HLS, widget, dokumen→gambar | induk |
| SRV-07 | Playlist bersarang dengan prioritas, jadwal RRULE, target layar/grup; timeline preview | 5.1, 5.5 |
| SRV-08 | Transcoding hemat CPU hanya bila perlu; H.264 dasar + AAC; HEVC bila didukung layar | 2.1 |
| SRV-09 | Pembuatan manifest per layar, ditandatangani ES256 (RFC 8785), ETag, `manifest.changed` | 5.2, 5.3 |
| SRV-10 | Rotasi kunci penandatangan lewat `keys` di manifest | 5.4 |
| SRV-11 | WebSocket `signage.v1`, SSE, polling; heartbeat; layar offline setelah 90 s | 3.3, 3.4 |
| SRV-12 | Perintah ke layar: reload, restart, screenshot, logs, check, rename, reset, migrate, freeze; bertanda tangan; latensi < 2 s | 3.3, 8.3 |
| SRV-13 | Siaran darurat dan pencabutan | 5.1 |
| SRV-14 | Alur persetujuan konten dan pembekuan perubahan (change freeze) | 6.2 |
| SRV-15 | Layanan aset dengan Range/ETag (penyerahan file oleh proxy) | 2, 3.1 |
| SRV-16 | Umpan pembaruan aplikasi `/updates/{platform}/latest` kompatibel Tauri updater | 5.1 |
| SRV-17 | Kebijakan per layar: `policy` (volume 0–100, heartbeat_s, download_parallel, domain_allowlist, free_space_min) | 5.2 |
| SRV-18 | Bukti tayang (proof-of-play) dan audit dengan retensi 180 hari / 36 bulan, ringkasan harian, ekspor CSV, pembersihan harian | 8.5 |
| SRV-19 | Pemantauan: `/healthz`, `/metrics` (internal), peringatan layar offline di CMS | 8.1 |
| SRV-20 | Cadangan harian server-side (DB + konfigurasi), pemulihan terdokumentasi, salinan kunci penandatangan dan `.env` di media offline | 7.3 |
| SRV-21 | TLS dari CA internal Caddy dengan IP server sebagai SAN; sidik jari root CA ditampilkan untuk Setup node | 4.3 |
| SRV-22 | Instalasi dan pembaruan lewat Docker Compose + prosedur teknisi | 7.2, 7.5 |
| SRV-23 | Anti-SSRF snapshot, rate limit, header keamanan, proteksi WebSocket | 6.3 |

## 4. Kebutuhan non-fungsional
| Aspek | Target |
|---|---|
| Ketersediaan | 99,5% jam operasional (satu server) |
| Latensi perintah ke layar terhubung | < 2 detik |
| Layar saat server mati | Tayang dari cache tanpa batas waktu |
| RTO / RPO | 4 jam / 24 jam (RPO penuh hanya untuk korupsi logis; tanpa disk cadangan terpisah) |
| Sumber daya | RAM idle < ~1,5 GB, 15 layar tersambung |
| Penyimpanan | Maks 80 GB termasuk OS dan Docker (anggaran di AGENTS.md) |
| Keamanan | Seluruh kontrol SDD bagian 6; audit keamanan sebelum produksi |
| Biaya | Hanya perangkat lunak open-source tanpa langganan |

## 5. Di luar lingkup tahap awal
Multi-organisasi, SSO, DNS/nama host publik, SMTP/email, MDM, iOS, cloud/hybrid/relay, GPU wajib, disk cadangan terpisah, Redis, MediaMTX.

## 6. Kriteria penerimaan (ringkas, rinci di TESTING.md)
1. Teknisi memasang server dari nol mengikuti prosedur dan semua verifikasi lulus.
2. Node (repo `signage-node`) dapat register, pairing, menarik manifest, mengunduh aset, mengirim heartbeat, menerima perintah (uji lintas-repo).
3. Layar ditandai offline ≤ 2 menit setelah koneksi putus dan online ≤ 2 menit setelah pulih.
4. Manifest/perintah bertanda tangan salah ditolak node (uji dengan server palsu).
5. Unggah 20 video 4K × 640 MB tanpa melebihi anggaran disk; tanpa transcoding bila kompatibel.
6. Pemulihan dari cadangan berhasil dalam RTO.

## 7. Asumsi dan risiko
Disk tunggal 80 GB ketat (pantau); cadangan di disk yang sama tidak melindungi dari kegagalan disk (salinan kunci offline wajib); transcoding 4K di CPU lambat (sarankan unggah H.264/HEVC); HEVC bergantung dukungan perangkat layar.
