# AGENTS.md — signage-node

Instruksi untuk agen pengembang (Antigravity). **Baca berkas ini lebih dulu, lalu `docs/`.**
Sumber kebenaran: SDD v2.1.0 (ringkasannya di `docs/`). Untuk antarmuka ke server, `docs/PROTOCOL_CONTRACT.md` (v1.2) menang dan identik dengan repo server.

## Tujuan
Aplikasi layar (node) digital signage yang tayang otonom/offline-first: menarik manifest bertanda tangan dari server, menyimpan aset lokal, menayangkan konten (gambar, video hingga 4K dengan audio, animasi, web, YouTube, HLS, widget), mengunci layar, mengirim heartbeat, dan menjalankan perintah bertanda tangan.

**Prioritas saat ini (v2.1.0):** node harus **autoplay saat dinyalakan/restart (shutdown normal maupun mati listrik), otomatis tersambung ke server, dan tahan galat**. Platform prioritas: **Linux kiosk** pada dua profil, A = Raspberry Pi 4/5, B = mini PC x86-64 (arsitektur: node-host + Chromium kiosk). Windows/Android/Tauri/macOS tetap ada di repo tetapi **ditunda** (lihat DEC-004).

## Dokumen yang harus dibaca (berurutan)
| Berkas | Isi |
|---|---|
| `docs/PRD.md` | Kebutuhan (AN-01..AN-26), kriteria penerimaan |
| `docs/ARCHITECTURE.md` | Player Core, shell Linux Kiosk (`apps/host`), adaptor, urutan boot, matriks galat |
| `docs/PROTOCOL_CONTRACT.md` | Kontrak server↔node v1.1 (kode galat, perilaku auth) |
| `docs/IMPLEMENTATION_PLAN.md` | Tugas bernomor, berurutan, dengan kriteria selesai |
| `docs/TESTING.md` | Strategi uji, uji injeksi galat, definisi selesai |
| `docs/SECURITY.md` | Keamanan node (ND-01..ND-20), temuan NF-xx, uji SEC-T30..T44 |
| `docs/SECURITY_PROTOCOL.md` | Keamanan komunikasi (SC-01..SC-21), identik dengan repo server |
| `docs/DECISIONS.md` | ADR (baca DEC-004..DEC-008) |
| `docs/OPEN_QUESTIONS.md` | Pertanyaan terbuka; tambahkan di sini bila ragu |

## Status kode saat ini (hasil audit 2026-12-01) — jangan dianggap sudah benar
Kode **belum** memenuhi beberapa aturan di bawah. Perbaikan adalah tugas di `IMPLEMENTATION_PLAN.md`:
- `start`=Vite dev server; tidak ada autostart, kiosk loop, unit systemd (N-01).
- `401`/`404` pada sync → hapus `player_config` **dan** kunci (N-02). **Dilarang dipertahankan.**
- Verifikasi tanda tangan di browser `return true` (N-03); `manifest.keys` dipercaya sendiri.
- Kunci di `localStorage`, aset di IndexedDB (N-04); unduhan seluruhnya ke memori (N-05).
- Backoff maks 10 dtk tanpa jitter awal (N-06); offset jam tidak dipersist (N-07).
- Telemetri stub (`getFreeBytes`, `error_count`, screenshot kanvas palsu) (N-09).

## Stack (jangan diganti tanpa persetujuan)
- **Player Core**: TypeScript (strict); `packages/engine` bersama server.
- **Linux Kiosk Shell (BARU, prioritas)**: `apps/host` — Node.js 22 (ESM, TypeScript), tanpa framework berat (Fastify atau `node:http`), + Chromium/Chrome kiosk, systemd. Host memegang identitas, aset, jam, watchdog.
- **Desktop Tauri 2 / Android Kotlin / Browser-PWA**: dipertahankan, tidak dikembangkan pada fase ini. Browser/PWA (`apps/web`) tetap menjadi UI yang dimuat oleh host dan mode pengembangan.
- Uji: Vitest, `cargo test` (hanya bila menyentuh Tauri), Playwright, skrip bash untuk uji injeksi galat.

## Struktur repo (target)
```
packages/engine         # RRULE/playlist (bersama server)
packages/protocol       # tipe, JSON Schema, fixture kontrak, constants
packages/player-core    # TS: connection, sync, scheduler, renderer, lock, command, telemetry, clock
apps/web                # UI Player (dimuat host); adapters/web.ts (dev), adapters/host.ts (BARU)
apps/host               # BARU: node-host Linux (state, media, sysinfo, notify/watchdog)
apps/desktop            # Tauri (ditunda)   apps/android (ditunda)
deploy/linux            # BARU: signage-node.service, signage-kiosk.sh, node.env.example, install-autostart.sh, fallback.html
tools/server-sim        # server palsu: manifest, WS, perintah, mode rusak (tambah: clock_skew, device_not_found, putus di tengah unduhan)
docs/  reports/
```

## Perintah
`pnpm i` · `pnpm lint` · `pnpm typecheck` · `pnpm test` · `pnpm test:contract` · `pnpm --filter @signage/web build` · `pnpm --filter @signage/host build` · `pnpm test:fault` (uji injeksi galat, ditambahkan di tugas N0-9).
Tugas selesai hanya bila lint, typecheck, test, dan test:contract hijau **dan** kriteria selesai tugas di `IMPLEMENTATION_PLAN.md` terpenuhi.

## Aturan keras
1. **Outbound-only ke jaringan.** Node hanya membuka koneksi keluar ke server (443). Satu-satunya listener yang diizinkan adalah `127.0.0.1` (loopback) milik `apps/host`; tidak boleh mengikat `0.0.0.0` atau antarmuka LAN. *(Amandemen DEC-005.)*
2. **Offline-first.** Tayangan tidak pernah bergantung pada koneksi. Cold start tanpa jaringan: tayang ≤ 60 detik dari manifest tersimpan (manifest diverifikasi tanda tangannya).
3. **Verifikasi tanda tangan nyata** (ES256) untuk manifest dan perintah di **semua** mode, termasuk browser. Dilarang `return true` sebagai pengganti verifikasi. Kunci publik server dipin dari pairing (`server_signing_keys`); `manifest.keys` hanya menambah kunci bila ditandatangani kunci yang sudah dipercaya. Gagal → tolak, catat `manifest_reject`, pakai manifest lama.
4. **Aktivasi atomik** setelah semua aset lengkap dan SHA-256 cocok. Unduhan memakai `Range` per potongan ≤ 8 MiB, resume, berkas `.part`, tidak pernah seluruh berkas di memori. GC aset hanya **setelah** manifest baru aktif penuh dan lewat masa tenggang 24 jam.
5. **TLS pinning ke root CA internal** (`ca_fingerprint`), bukan trust store OS. Pada Linux Kiosk dilakukan oleh `apps/host` (lapisan jaringan); halaman memanggil host, bukan server langsung (fase N1-10). Sebelum N1-10 selesai, catat penyimpangan di `DECISIONS.md`.
6. **Kunci perangkat** ECDSA P-256 tidak boleh berada di `localStorage`/JS halaman. Pada Linux Kiosk kunci hidup di `apps/host` (`StateDirectory`, `0600`) dan penandatanganan dilakukan host (`POST /__sign`). Jangan pernah mencatat kunci, token, atau PIN.
7. **PIN keluar**: simpan hanya verifier PBKDF2-SHA256 (600000 iterasi); 5 salah → kunci 5 menit lalu backoff; verifikasi lokal.
8. **Audio wajib** dan autoplay tanpa gestur: Chromium `--autoplay-policy=no-user-gesture-required`; cadangan bisu + lencana tetap ada. Satu sumber audio aktif; volume `policy.volume`.
9. **Codec**: H.264+AAC dasar; HEVC hanya bila MediaCapabilities mendukung; laporkan `capabilities` jujur; turunkan rendisi bila frame terlewat berulang.
10. **Tanpa MDM, tanpa produk berbayar/proprietary**; provisioning lewat `install-autostart.sh`, `node.env`, atau berkas `signage-node.json`.
11. **Nilai bersama** (heartbeat, backoff, antrean, toleransi jam) hanya dari modul `constants` yang cocok dengan `PROTOCOL_CONTRACT.md` §2. Backoff sambung ulang 1→60 dtk, jitter 20%, ditambah jitter awal 0–15 dtk pada boot.
12. **Jam**: waktu server terkoreksi untuk jadwal dan `X-Ts`; offset dan `clock_anchor` dipersist; jam efektif = `max(jam sistem + offset, anchor)`. Sebelum request bertanda tangan pertama, ambil `GET /healthz`.
13. **Identitas tidak pernah dihapus otomatis** (kontrak §10). Pada 401/404 klasifikasikan dulu (`clock_skew`, `device_not_found`, `device_revoked`, `transient`). Yang boleh menghapus identitas: `cmd.reset` bertanda tangan, tindakan operator, pair ulang berhasil.
14. **Layar tidak boleh kosong tanpa sebab yang disengaja**: urutan cadangan manifest aktif → manifest sebelumnya → `fallback.html` → layar netral berkode diagnosis. Satu item rusak dilewati ≤ 2 detik, bukan menghentikan playlist.
15. **Penulisan berkas kritis atomik**: tulis ke `.tmp` → `fsync` → `rename`; berkas rusak jatuh ke cadangan, bukan diam-diam kosong. Dilarang menghapus profil peramban atau `StateDirectory` sebagai "pemulihan".

## Aturan keamanan (WAJIB; rincian di `docs/SECURITY.md` dan `docs/SECURITY_PROTOCOL.md`)
16. **Dilarang** `return true`/melewati verifikasi, mematikan pemeriksaan TLS/SAN/pin, `--no-sandbox`, `--remote-debugging-port` TCP, `http://` untuk server, atau menaruh kunci/token di `localStorage`/log/URL.
17. Setup, pergantian server, dan keluar dari kiosk pada node `PAIRED` **wajib PIN**; penghitung kunci PIN dipersist.
18. Perintah hanya dieksekusi bila: tanda tangan benar, `device_id` milik node, belum kedaluwarsa, `command_id` belum pernah dieksekusi. Manifest hanya diterima bila `serial` ≥ aktif dan `screen_id` benar.
19. Endpoint host `/__*` wajib memeriksa `Host`, `Origin`, `Sec-Fetch-Site`, dan token per-boot; tidak ada endpoint yang menjalankan shell atau membaca jalur sembarang.
20. Konten web hanya dari allowlist, dalam iframe `sandbox="allow-scripts"` tanpa `allow-same-origin`; profil `strict` adalah bawaan.
21. Updater tetap **nonaktif** sampai server menyajikan tanda tangan minisign nyata dan node memverifikasi dengan kunci tertanam.
22. Setiap tugas yang menyentuh jaringan/identitas/penyimpanan menambah uji `SEC-T*` terkait; PR tanpa uji keamanan relevan tidak dianggap selesai.

## Larangan
- Jangan menjalankan Vite dev server di perangkat produksi.
- Jangan menambah dependensi besar atau layanan cloud. Jangan mengubah stack tanpa ADR.
- Jangan melemahkan uji agar lulus. Jangan menandai tugas selesai tanpa bukti uji.
- Jangan menyalin/memuat isi `data/` milik pengguna ke log atau dokumen.

## Gaya kerja (Antigravity)
- Buat **rencana singkat** sebelum menulis kode, lalu kerjakan **satu tugas** (`N0-x`, `N1-x`) per PR/commit; tandai `[x]` di `IMPLEMENTATION_PLAN.md`; catat keputusan di `docs/DECISIONS.md`.
- Mulai tiap tugas dari uji (fixture kontrak atau uji gagal), lalu kode, lalu jalankan semua perintah di atas.
- Jika SDD/dokumen ambigu atau bertentangan dengan kode, **jangan menebak**: tulis di `docs/OPEN_QUESTIONS.md` dan lanjutkan tugas lain.
- Hasil uji pada perangkat nyata (profil A dan B) dicatat di `reports/` memakai templat di `docs/TESTING.md`.
- Teks UI dan dokumen Indonesia; kode/komentar boleh Inggris.
