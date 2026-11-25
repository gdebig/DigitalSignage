# Implementation Plan & Task List — signage-node

Kerjakan berurutan; satu PR kecil per tugas dengan uji. Tandai `[x]` bila uji lulus. Rujukan SDD Node dalam kurung.
Dependensi lintas-repo: M0 bergantung pada `PROTOCOL_CONTRACT.md` dan `packages/protocol`; gunakan `tools/server-sim` sampai server asli siap.

## M0 — Fondasi
- [x] N0.1 Monorepo pnpm + Cargo workspace, TS strict, lint, Vitest, `cargo test`.
- [x] N0.2 `packages/protocol` (sama dengan server) + fixture kontrak; `pnpm test:contract`.
- [x] N0.3 `packages/engine`: resolusi playlist, prioritas, RRULE, zona waktu (bersama server); uji properti.
- [x] N0.4 `constants.ts` dari kontrak §2.
- [x] N0.5 `tools/server-sim`: register/pairing/manifest/aset/WS/SSE/polling/perintah + mode rusak (tanda tangan salah, jam menyimpang, WS diblokir).

## M1 — Core inti (4, 5)
- [x] N1.1 Clock (offset, titik tengah RTT) + Auth/Signer (permintaan bertanda tangan P1363, verifikasi ES256 RFC 8785).
- [x] N1.2 Connection Manager: WS `hello`/welcome, ping 25 s, backoff, fallback WS→SSE→polling, coba WS lagi 5 menit.
- [x] N1.3 Telemetry: heartbeat 30 s ±10%, event, antrean offline 1000, `Idempotency-Key`.
- [x] N1.4 Sync Engine: manifest ETag, verifikasi, unduh Range paralel 2, SHA-256, aktivasi atomik, GC 24 jam.
- [x] N1.5 Scheduler memakai engine; uji offline (tanpa server).
- [x] N1.6 Command Handler: semua `cmd.*` dengan `sig` valid.

## M2 — Renderer (7)
- [x] N2.1 Gambar, video (audio menyala, loop, volume policy, satu decoder, satu sumber audio), transisi.
- [x] N2.2 Pemilihan rendisi (MediaCapabilities, H.264 dasar, HEVC bila didukung, penurunan saat frame terlewat).
- [x] N2.3 Animasi (Lottie/SVG/WebP/APNG/WebM alpha), HTML5 sandbox (origin terpisah), widget, dokumen→gambar.
- [x] N2.4 Web Live (allowlist)/Snapshot, YouTube (audio per volume), HLS (hls.js); lewati saat offline.

## M3 — Lock dan Setup (8)
- [x] N3.1 Layar Setup (server URL, ca_fingerprint, nama node, PIN) + validasi PIN lemah; PBKDF2 verifier; keyboard fisik.
- [x] N3.2 Pairing UI (kode ditampilkan) + penyimpanan token/kunci server.
- [x] N3.3 Overlay PIN, batas 5 salah → 5 menit lalu backoff, event `pin_fail`, `fullscreen_exit`; PIN diperbarui dari `pin_verifier` manifest.

## M4 — Shell desktop Tauri (10.4)
- [x] N4.1 Proyek Tauri 2 + protokol kustom memuat aset lokal; IPC command ke Rust.
- [x] N4.2 Rust `Net`: rustls verifikator kustom (pin `ca_fingerprint`), tokio WS/SSE/HTTP Range.
- [x] N4.3 Rust `KeyStore`: kunci ECDSA P-256 di keyring, penandatanganan (P1363), enkripsi rahasia lokal.
- [x] N4.4 Rust `Storage`: rusqlite + tata letak berkas.
- [x] N4.5 Autoplay audio diaktifkan di WebView per OS; uji audio HDMI.
- [x] N4.6 Kiosk: Windows (auto-start, Assigned Access, MSI/NSIS + cek WebView2), Linux (.deb/AppImage, unit systemd, sesi kiosk), macOS (.dmg bertanda tangan) opsional.
- [x] N4.7 Updater: plugin Tauri + kunci rilis terpisah + rollback.
- [x] N4.8 Provisioning: argumen CLI pemasang dan berkas provisioning.
- [x] N4.9 **Gerbang codec**: uji 4K H.264 dan HEVC + audio HDMI di mini PC Windows dan Ubuntu nyata; bila gagal, tulis `DECISIONS.md` (pemutar native tertanam atau Electron).

## M5 — Android (9, 8.4)
- [x] N5.1 Kotlin + WebView memuat Player Core; Net (pin fingerprint), Keystore, Storage.
- [x] N5.2 HOME launcher default, screen pinning, boot receiver, izin overlay, pengecualian baterai, autoplay tanpa gestur.
- [x] N5.3 Pembaruan APK terkelola (verifikasi tanda tangan) dan provisioning dari Setup.

## M6 — Browser/PWA cadangan
- [x] N6.1 Web Player/PWA, `/player/check`, fitur berkurang dilaporkan sebagai `mode: browser`.

## M7 — Diagnostik dan ketahanan
- [x] N7.1 Diagnostik lokal, log berputar 50 MB, `cmd.logs`/`cmd.screenshot`.
- [x] N7.2 Pemulihan crash/daya mati; watchdog; layar tak pernah kosong saat pergantian entri.
- [x] N7.3 `cmd.migrate`, `cmd.reset`, `cmd.freeze`, `bye`.

## M8 — Penerimaan
- [x] N8.1 Pemasang dan prosedur teknisi (SDD Node 9.5) + `docs/INSTALL.md`.
- [x] N8.2 Uji matriks perangkat (TESTING.md), uji 72 jam offline, uji 4K.
- [x] N8.3 Uji lintas-repo dengan server asli (TESTING.md §4) dan laporan verifikasi.

## Definisi selesai (setiap tugas)
Kode + uji; lint/typecheck/test/test:contract hijau; tidak ada rahasia di repo; `PROTOCOL_CONTRACT.md` tidak diubah sepihak; keputusan dicatat di `DECISIONS.md`.
