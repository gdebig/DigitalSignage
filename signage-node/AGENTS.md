# AGENTS.md — signage-node

Instruksi untuk agen pengembang (Antigravity). Baca berkas ini lebih dulu, lalu `docs/`.
Sumber kebenaran: SDD Node dan SDD Server (ringkasan di `docs/`). Untuk antarmuka ke server, `docs/PROTOCOL_CONTRACT.md` menang (identik dengan repo server).

## Tujuan
Aplikasi layar (node) digital signage yang tayang otonom/offline-first: menarik manifest bertanda tangan dari server, menyimpan aset lokal, menayangkan konten (gambar, video hingga 4K dengan audio, animasi, web, YouTube, HLS, widget), mengunci layar, mengirim heartbeat, dan menjalankan perintah bertanda tangan. Tahap awal: Windows, Ubuntu (Linux), Android, plus Browser/PWA sebagai cadangan. macOS opsional/menyusul. iOS ditunda.

## Dokumen yang harus dibaca
| Berkas | Isi |
|---|---|
| `docs/PRD.md` | Kebutuhan (AN-01..AN-14) dan kriteria penerimaan |
| `docs/ARCHITECTURE.md` | Player Core, shell per platform, penyimpanan, keamanan |
| `docs/PROTOCOL_CONTRACT.md` | Kontrak dengan server |
| `docs/IMPLEMENTATION_PLAN.md` | Tahapan dan tugas (berurutan) |
| `docs/TESTING.md` | Uji, matriks perangkat, definisi selesai |

## Stack (jangan diganti tanpa persetujuan)
- **Player Core**: TypeScript (strict), dijalankan di mesin web mana pun; `packages/engine` (resolusi playlist/RRULE) bersama server.
- **Desktop**: **Tauri 2** (Rust) — WebView2 (Windows), WebKitGTK + GStreamer (Linux), WKWebView (macOS). BUKAN Electron (Electron hanya cadangan bila uji codec/4K/audio gagal; putuskan lewat `docs/DECISIONS.md`).
- **Android**: Kotlin + Android System WebView, peluncur HOME default + screen pinning (tanpa Device Owner).
- **Browser/PWA**: cadangan, fitur berkurang.
- Rust: `tokio`, `rustls` (verifikator sertifikat kustom), `rusqlite`, `keyring`, `p256`, `sha2`, `pbkdf2`, plugin `tauri-plugin-updater`. Uji: Vitest (core), `cargo test`, Playwright/WebDriver untuk E2E, JUnit/Espresso untuk Android.

## Struktur repo
```
packages/engine        # RRULE/playlist (bersama server)
packages/protocol      # tipe + JSON Schema + fixture kontrak (bersama server)
packages/player-core   # TS: connection, sync, scheduler, renderer, lock UI, command, telemetry
apps/desktop           # Tauri: src-tauri (Rust: net, store, keystore, kiosk, updater), UI memuat player-core
apps/android           # Kotlin
apps/web               # Web Player / PWA
tools/server-sim       # server palsu untuk uji (manifest, WS, perintah, mode rusak)
docs/
```

## Perintah
`pnpm i` · `pnpm lint` · `pnpm typecheck` · `pnpm test` · `pnpm test:contract` · `pnpm tauri dev` · `pnpm tauri build` · `cargo test` · `./gradlew test`.
Tugas selesai hanya bila lint, typecheck, test, dan test:contract hijau.

## Aturan keras
1. **Outbound-only**: node hanya membuka koneksi keluar ke server port 443. Tidak ada listener masuk.
2. **Offline-first**: tayangan tidak pernah bergantung pada koneksi. Heartbeat gagal tidak menghentikan tayangan. Cold start tanpa jaringan: tayang ≤ 60 detik dari manifest tersimpan setelah memverifikasi tanda tangannya.
3. **Verifikasi tanda tangan** manifest dan perintah (ES256) dengan kunci publik server yang disimpan saat pairing. Tolak yang salah, catat `manifest_reject`, pakai manifest sah terakhir.
4. **Aktivasi atomik**: ganti manifest aktif hanya setelah semua aset lengkap dan SHA-256 cocok. Unduhan memakai Range dan dapat dilanjutkan.
5. **TLS pinning ke root CA**: terima koneksi hanya bila rantai berakhir pada CA dengan SHA-256 = `ca_fingerprint`; jangan memakai trust store OS. Di desktop dilakukan di lapisan Rust; WebView memuat aset lokal lewat protokol kustom dan TIDAK memanggil server langsung.
6. **Kunci perangkat** ECDSA P-256 tidak dapat diekspor (keystore OS/Android Keystore); setiap permintaan REST ditandatangani sesuai kontrak §3 (format P1363). Jangan pernah mencatat kunci, token, atau PIN.
7. **PIN keluar**: simpan hanya verifier PBKDF2-SHA256 (600000 iterasi); 5 salah → kunci 5 menit lalu backoff; verifikasi lokal; tidak ada layar sentuh — PIN diketik lewat keyboard fisik sementara yang dipasang teknisi.
8. **Audio wajib**: semua layar memutar audio (output HDMI). Hanya satu sumber audio aktif; volume dari `policy.volume` (0–100). Autoplay tanpa gestur harus diaktifkan di shell (WebView2/WKWebView/WebKitGTK, Android `setMediaPlaybackRequiresUserGesture(false)`, flag `--autoplay-policy=no-user-gesture-required` untuk browser kiosk).
9. **Codec**: H.264+AAC adalah dasar; HEVC didukung bila MediaCapabilities melaporkan dukungan; laporkan `capabilities` jujur. Turunkan rendisi bila frame terlewat berulang, laporkan sebagai event.
10. **Tanpa MDM, tanpa produk berbayar/proprietary**; provisioning manual oleh teknisi (layar Setup; argumen CLI pemasang atau berkas provisioning di desktop). Android tanpa Device Owner.
11. Nilai bersama (heartbeat, backoff, antrean, dll.) hanya dari modul `constants` yang cocok dengan `PROTOCOL_CONTRACT.md` §2.
12. Jam: pakai waktu server terkoreksi (`X-Server-Time`/`welcome`/ack) untuk jadwal dan `X-Ts`; jadwal dihitung pada zona waktu layar.

## Gaya kerja
- Satu tugas dari `IMPLEMENTATION_PLAN.md` per PR; tandai `[x]`; catat keputusan di `docs/DECISIONS.md`.
- Jika SDD ambigu, tulis di `docs/OPEN_QUESTIONS.md`, jangan menebak.
- Hasil uji perangkat nyata (mini PC Windows dan Ubuntu, perangkat Android) dicatat di `reports/`.
- Teks UI dan dokumen Indonesia; kode/komentar boleh Inggris.
