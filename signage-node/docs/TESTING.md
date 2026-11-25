# Testing & Verification — signage-node

Turunan SDD Node 10.7, 11.1, 11.2 dan 9.5. Tugas selesai hanya bila uji relevan lulus.

## 1. Lapis uji
| Lapis | Alat | Cakupan |
|---|---|---|
| Unit core | Vitest | engine/RRULE+zona waktu, Clock, Signer, verifikasi tanda tangan, Sync, backoff, antrean, PIN lock |
| Unit Rust | `cargo test` | verifikator pin CA, tanda tangan P1363, storage, keystore |
| Kontrak | JSON Schema + fixture bersama | semua pesan, manifest, header (lihat §4) |
| Komponen | `tools/server-sim` | skenario koneksi, fallback, perintah, manifest rusak |
| E2E | Playwright/WebDriver (desktop), Espresso (Android) | Setup→pairing→tayang |
| Perangkat nyata | manual + skrip | codec/4K/audio, kiosk, daya mati |

## 2. Uji wajib per area
**Offline-first**: matikan server saat tayang → tetap tayang; cabut jaringan 72 jam (atau jam dipercepat) → tidak ada layar kosong; setelah pulih antrean event terkirim dan manifest terbaru aktif pada pergantian entri; cold start tanpa jaringan → tayang ≤ 60 s.
**Koneksi**: WS ok → hello valid → welcome; 3 kegagalan WS → SSE; SSE gagal → polling 30 s; WS dicoba lagi tiap 5 menit; backoff 1/2/4…60 s jitter 20%; patuhi `Retry-After`; heartbeat 30 s ±10%; heartbeat tertunda diringkas.
**Keamanan jaringan**: sertifikat dari CA dengan fingerprint salah → ditolak; CA benar + IP SAN → diterima; sertifikat server diganti oleh CA sama → tidak terpengaruh; `cmd.migrate` ke root CA baru berhasil.
**Tanda tangan**: manifest tanda tangan salah/kid tak dikenal → ditolak, event `manifest_reject`, manifest lama lanjut; perintah tanpa `sig` valid diabaikan; rotasi kunci via `keys` diterima.
**Sync**: ETag 304; aset hilang/hash salah → manifest baru tidak aktif; unduhan terputus dilanjutkan (Range); ruang tidak cukup → tunda + laporkan; GC aset setelah 24 jam; aktivasi atomik (tak ada keadaan setengah).
**Waktu**: jam perangkat salah → jadwal tetap benar berkat offset; header `X-Ts` memakai waktu terkoreksi; `clock_skew` dilaporkan.
**Scheduler**: RRULE, prioritas, playlist bersarang, zona waktu layar, tanpa server.
**Renderer**: tiap tipe konten; YouTube error embed → entri dilewati + event `entry_skipped`; konten butuh jaringan dilewati saat offline (Snapshot dipakai bila ada); satu decoder video aktif; memori tidak naik pada loop 24 jam.
**Audio**: video dan YouTube bersuara otomatis tanpa gestur; volume mengikuti `policy.volume` (0, 50, 100); hanya satu sumber audio; audio keluar HDMI terdengar pada monitor; perubahan volume dari manifest berlaku tanpa restart.
**Codec**: H.264 1080p/4K dan HEVC 4K 640 MB: MediaCapabilities melapor benar; pemilihan rendisi sesuai; penurunan rendisi saat frame terlewat; event dilaporkan.
**Lock**: keluar fullscreen → overlay PIN; 5 salah → kunci 5 menit, backoff, event; PIN diganti di CMS berlaku setelah sinkron, termasuk offline; PIN lemah ditolak di Setup; tanpa sentuh — PIN lewat keyboard fisik.
**Perintah**: reload, restart, screenshot (unggah), logs (unggah), check, rename, reset (kembali ke Setup), migrate, freeze; `bye{revoked}`.
**Pembaruan**: versi baru bertanda tangan terpasang; tanda tangan/hash salah ditolak; pembaruan gagal → rollback otomatis dan tayangan tidak berhenti.
**Crash/daya mati**: kill proses dan putus daya saat unduhan/tayang → pulih otomatis tanpa kerusakan data.
**Provisioning**: argumen CLI dan berkas provisioning mengisi server_url/ca_fingerprint/awalan nama; Setup manual sebagai cadangan.

## 3. Matriks perangkat (SDD 11.2)
| Platform | Konfigurasi | Wajib lulus |
|---|---|---|
| Windows 10 dan 11 mini PC | Tauri + WebView2 (+ekstensi HEVC bila perlu) | Semua §2 termasuk 4K H.264/HEVC + audio HDMI, Assigned Access, MSI/NSIS, updater |
| Ubuntu 22.04 dan 24.04 mini PC | Tauri + WebKitGTK + GStreamer (libav, vaapi) | Idem; sesi kiosk, systemd, .deb dan AppImage |
| Android 10+ (perangkat nyata yang dipakai) | Kotlin WebView | Setup, HOME launcher, pinning, overlay, baterai, boot, audio HDMI |
| Browser | Chrome/Edge terbaru, Chromium Ubuntu | Mode cadangan: tayang, heartbeat, `/player/check`, fitur berkurang dilaporkan |
| macOS (opsional) | Tauri + WKWebView | Setelah tahap awal |
Pada tiap baris juga uji: pemulihan setelah daya mati, 72 jam offline, pembaruan aplikasi.

## 4. Verifikasi kompatibilitas lintas-repo (WAJIB)
1. Fixture kontrak dan vektor kripto identik dengan repo server (`packages/protocol/fixtures`). Implementasi TypeScript (WebCrypto), Rust (`p256`) dan Kotlin harus: (a) menghasilkan tanda tangan permintaan yang diverifikasi server, (b) memverifikasi manifest dan perintah bertanda tangan server dengan hasil yang sama.
2. `tools/server-sim` meniru perilaku server per kontrak, termasuk mode salah; ini bukan pengganti server asli.
3. Skenario integrasi dengan server asli (lihat TESTING.md server §4) dijalankan pada mini PC Windows dan Ubuntu serta Android: pairing, publikasi playlist campuran dengan audio HDMI, server mati/hidup, perintah, ganti PIN, rotasi kunci, `cmd.migrate`, manifest rusak.
4. Perbedaan perilaku dicatat sebagai bug pada repo yang melanggar kontrak; kontrak diubah hanya lewat perubahan bersama di kedua repo.

## 5. Laporan
`reports/verification-<tanggal>.md`: perangkat, OS, versi aplikasi, hasil per bagian, angka ukur (waktu cold start, memori setelah 24 jam, frame terlewat 4K, waktu online/offline terdeteksi), temuan terbuka. Hasil gerbang codec (N4.9) wajib ada sebelum M5 dan seterusnya dinyatakan stabil.

## 6. Definisi selesai rilis
Semua uji §2 lulus pada perangkat §3 baris wajib; §4 lulus; teknisi menyelesaikan prosedur 9.5 sendirian pada perangkat bersih dan semua verifikasi lulus.
