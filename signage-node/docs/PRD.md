# PRD — Aplikasi Node (Layar) Digital Signage

Turunan SDD Node. Versi: draft 1.0.

## 1. Tujuan dan konteks
Aplikasi di setiap layar (monitor 46", 16:9, sebagian 4K) yang menayangkan konten dari server on-premise dan tetap tayang tanpa server/jaringan. 10–15 layar, satu LAN, server diakses lewat IP tetap dengan sertifikat CA internal.

## 2. Perangkat sasaran
| Platform | Tahap awal | Catatan |
|---|---|---|
| Windows 10/11 x64 (mini PC) | Ya | Tauri + WebView2 Runtime; Assigned Access untuk penguncian |
| Ubuntu 22.04/24.04 x64 (mini PC) | Ya | Tauri + WebKitGTK/GStreamer; sesi kiosk, systemd |
| Android 10+ | Ya | Kotlin WebView; HOME launcher + screen pinning; tanpa reset pabrik/Device Owner |
| Browser/PWA | Cadangan | Pratinjau/uji/layar sementara; fitur berkurang |
| macOS | Opsional (menyusul) | Tauri + WKWebView |
| iOS, Raspberry Pi, Android box | Tidak | Ditunda |
Layar: tanpa sentuh, audio wajib lewat HDMI, penyimpanan lokal ≥ 64 GB untuk 4K (4 core, 8 GB RAM).

## 3. Pengguna
Teknisi (instalasi dan Setup), Admin (lewat CMS: pairing, perintah, PIN), pengamat layar (tidak berinteraksi).

## 4. Kebutuhan fungsional
| ID | Kebutuhan | SDD Node |
|---|---|---|
| AN-01 | Setup boot pertama: alamat server (IP), sidik jari CA, nama node, PIN keluar | 8.1 |
| AN-02 | Pairing dengan kode dan pengikatan ke server | SDD Server 3.5 |
| AN-03 | Heartbeat periodik dengan sambung ulang otomatis (WS→SSE→polling) | 4.1, 5 |
| AN-04 | Sinkronisasi manifest dan aset (ETag, Range, SHA-256), aktivasi atomik | 5.2 |
| AN-05 | Tayangan otonom saat server/jaringan terputus, tanpa batas waktu | 4.2 |
| AN-06 | Semua tipe konten: gambar, video hingga 4K, animasi, web Live/Snapshot, YouTube, HLS, widget, dokumen | 7 |
| AN-07 | Penguncian layar, overlay PIN, batas percobaan | 8 |
| AN-08 | Perintah server bertanda tangan: reload, restart, screenshot, logs, check, rename, reset, migrate, freeze | SDD Server 3.3 |
| AN-09 | Pembaruan aplikasi bertanda tangan dengan rollback otomatis (Tauri updater) | 9.2 |
| AN-10 | Diagnostik lokal (setara `/player/check`) dan log berputar 50 MB | 9.4, 6.4 |
| AN-11 | Pulih otomatis setelah crash/daya mati; tayang kembali tanpa jaringan | 4 |
| AN-12 | Melaporkan mode, versi, dan kemampuan perangkat (`capabilities`) | SDD Server 3.6 |
| AN-13 | Parameter provisioning dari Setup, argumen CLI pemasang, atau berkas provisioning (desktop) | 9.1, 10.5 |
| AN-14 | Audio video dan YouTube pada semua layar sesuai volume kebijakan (0–100); satu sumber audio aktif; lapor keluaran audio | 7.1, 7.2 |

## 5. Kebutuhan non-fungsional
- Keamanan: outbound-only; pin CA; verifikasi tanda tangan manifest/perintah; kunci tak dapat diekspor; PIN hanya verifier; layar tak dipercaya secara fisik (kunci berlapis).
- Kinerja: video 4K lancar pada perangkat yang lolos MediaCapabilities tanpa frame terlewat berlebihan; memori tidak membengkak (satu decoder video aktif, dibebaskan antar-entri).
- Ketahanan: antrean event offline 1000 entri; pembersihan aset tak dirujuk setelah 24 jam; ruang bebas ≥ 10% atau 5 GB.
- Ukuran aplikasi kecil (alasan memilih Tauri).

## 6. Kriteria penerimaan (SDD Node 10.7)
1. Daya hidup tanpa jaringan → tayang ≤ 60 detik dari manifest tersimpan.
2. Jaringan putus 72 jam → tayangan tidak berhenti, tidak ada layar kosong; setelah tersambung antrean event terkirim dan manifest terbaru aktif tanpa layar kosong.
3. Server menandai offline ≤ 2 menit setelah koneksi putus, online ≤ 2 menit setelah pulih.
4. Manifest tanda tangan salah ditolak; tayangan lama berlanjut.
5. Keluar fullscreen memunculkan overlay PIN; 5 PIN salah → kunci 5 menit dan dilaporkan.
6. Pembaruan aplikasi gagal → rollback otomatis, tayangan tidak berhenti.
7. Video 4K H.264 dan HEVC (bila didukung) tayang lancar dengan audio HDMI terdengar pada mini PC Windows dan Ubuntu.
8. Prosedur penyiapan layar (SDD Node 9.5) dapat dilakukan teknisi dan semua verifikasi lulus.

## 7. Di luar lingkup
MDM, sentuh/interaktif, iOS, Raspberry Pi/Android box, multi-organisasi, DNS publik.

## 8. Risiko utama
WebView bawaan OS berbeda codec/4K/audio (mitigasi: H.264+AAC dasar, uji per OS di mini PC nyata, opsi pemutar native tertanam atau kembali ke Electron); Android tanpa Device Owner (kiosk lebih lemah, perlu izin overlay + pengecualian baterai); layar tanpa sentuh membutuhkan keyboard USB sementara untuk Setup; HEVC bergantung ekstensi OS/decoder.
