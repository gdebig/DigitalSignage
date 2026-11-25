# Testing & Verification — signage-server

Turunan SDD Server 8.3–8.5 dan kriteria penerimaan SDD Node 10.7. Tugas dianggap selesai hanya bila uji relevan lulus.

## 1. Piramida uji
| Lapis | Alat | Cakupan |
|---|---|---|
| Unit | Vitest | engine/RRULE, kanonikalisasi RFC 8785, tanda tangan ES256, verifikasi ECDSA P1363, nonce, pemilihan rendisi, retensi |
| Integrasi | Vitest + Postgres (testcontainers) | auth, pairing, manifest, realtime, media pipeline, job |
| Kontrak | JSON Schema + OpenAPI (lihat §4) | semua pesan WS, endpoint node, manifest, updates |
| E2E | Playwright | CMS: login+MFA, unggah, playlist, publikasi, pairing, perintah |
| Beban/ketahanan | k6 + skrip | 15 koneksi WS + heartbeat, reconnect storm, server mati |
| Keamanan | skrip + manual | replay, tanda tangan palsu, SSRF, rate limit, CSRF |

## 2. Uji wajib per area
**Autentikasi perangkat**: permintaan valid → 200; `X-Ts` di luar ±5 menit → 401; nonce dipakai ulang → 409; tanda tangan diubah 1 bit → 401; token dicabut → 401; isi tubuh diubah → 401.
**WebSocket**: tanpa `hello` dalam 5 s → ditutup; `hello` valid → `welcome` berisi `server_time, heartbeat_s, manifest_version`; ping tiap 25 s; heartbeat → `ack` dengan `server_time`; 90 s tanpa heartbeat → layar offline (toleransi ≤ 2 menit total di CMS); pesan perintah memuat `sig` valid.
**Fallback**: WS diblokir → SSE → polling 30 s; WS dicoba lagi tiap 5 menit (uji dengan node simulator).
**Manifest**: ETag/304; tanda tangan dapat diverifikasi dengan kunci dari `keys`; urutan kunci kanonik; tanpa bidang waktu server; rotasi kunci (node lama tetap menerima); aktivasi atomik (aset hilang → tidak diaktifkan, sisi node).
**Pairing**: kode sekali pakai, kedaluwarsa, batas percobaan per IP; long-poll ±25 s.
**Media**: berkas kompatibel tidak di-transcode; video H.264/HEVC 4K 640 MB tersimpan apa adanya; transcode menghasilkan H.264+AAC stereo (trek audio ada); satu job sekaligus; EICAR ditolak; tipe isi palsu ditolak; Range resume benar.
**Rendisi**: capabilities `hevc` → HEVC asli; tanpa `hevc` → H.264; layar <3840 → ≤1080p.
**Perintah**: latensi <2 s ke layar terhubung; perintah ke layar offline tertunda lalu dikirim saat `hello`; `cmd.migrate` membawa server_url+fingerprint; `cmd.reset`.
**Retensi**: simulasi 65k rekaman/hari×180 hari muat di jatah log; pembersihan harian; peringatan >90%.
**Keamanan**: SSRF snapshot ke 127.0.0.1/169.254.169.254/10.x ditolak; CSRF; rate limit login; header HSTS/CSP; port selain 80/443 tertutup (nmap).
**Pencadangan**: backup → restore ke instans bersih → login, layar, media, manifest utuh; waktu < RTO 4 jam.
**Sumber daya**: RAM idle < ~1,5 GB dengan 15 node simulator terhubung; catat CPU.
**Kapasitas**: 20 file ×640 MB + rendisi + log + DB tidak melebihi anggaran; peringatan disk saat tinggi.

## 3. Pemantauan hasil
Setiap run menulis `reports/verification-<tanggal>.md`: versi, hasil per bagian, angka ukur (RAM, latensi, waktu restore), dan kegagalan terbuka.

## 4. Verifikasi kompatibilitas lintas-repo (WAJIB)
Tujuan: membuktikan server dan node benar-benar saling berbicara.
1. **Fixture kontrak bersama** di `packages/protocol/fixtures/`: contoh `hello`, `welcome`, `heartbeat`, `cmd.*`, `manifest` bertanda tangan, REST bertanda tangan (dengan kunci uji tetap) beserta hasil yang diharapkan. Berkas identik di repo node; `pnpm test:contract` memvalidasi skema dan memverifikasi tanda tangan.
2. **Vektor kripto**: pasangan kunci uji ECDSA dan ES256, dengan tanda tangan yang diketahui, dibuat satu kali; server harus memverifikasi tanda tangan dari implementasi WebCrypto, Rust (`p256`), dan Kotlin; server menghasilkan manifest yang harus terverifikasi oleh ketiganya.
3. **Node simulator** (`tools/node-sim`, Node.js): register→pairing→hello→heartbeat→sync→unduh→event→perintah; mendukung mode WS/SSE/polling, mode "tanda tangan salah", dan "jam menyimpang".
4. **Uji integrasi nyata** (setelah node M-tahap siap): `docker compose up` server + aplikasi desktop node (Windows dan Ubuntu) pada LAN; jalankan skenario:
   - pairing dengan kode dan layar muncul di CMS;
   - publikasi playlist (gambar + video H.264 + video HEVC 4K + YouTube) dan tayang dengan audio via HDMI;
   - matikan server: layar tetap tayang; hidupkan: layar online ≤ 2 menit, antrean event terkirim;
   - kirim `cmd.screenshot`, `cmd.logs`, `cmd.rename`, `cmd.freeze`;
   - ubah PIN di CMS lalu uji PIN baru di node (offline setelah manifest tersinkron);
   - rotasi kunci penandatangan;
   - `cmd.migrate` ke alamat/fingerprint baru;
   - manifest rusak (tanda tangan salah) ditolak node dan tayangan lama berlanjut.
5. Hasil uji lintas-repo dicatat di kedua repo; kegagalan adalah blocker rilis.

## 5. Definisi selesai rilis
Semua uji §2 lulus; §4 lulus dengan perangkat nyata; prosedur instalasi (SDD 7.5) dijalankan teknisi dari awal pada VM bersih tanpa bantuan; audit keamanan checklist SDD bagian 6 terisi.
