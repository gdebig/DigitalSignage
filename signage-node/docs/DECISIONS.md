# Keputusan Arsitektur & Implementasi (ADR) — signage-node

## DEC-001: Arsitektur Player Core & Antarmuka Adaptor
- **Konteks**: Aplikasi layar signage ditargetkan untuk desktop (Windows/Linux/macOS), Android, dan peramban/PWA sebagai cadangan. Logika sinkronisasi manifest, kriptografi ES256, resolusi jadwal RRULE, dan penanganan kegagalan jaringan harus konsisten di semua platform.
- **Keputusan**: Seluruh logika bisnis diisolasi di `packages/player-core` (TypeScript), berkomunikasi hanya melalui adaptor berantarmuka tetap (`Net`, `KeyStore`, `Storage`, `DeviceInfo`, `Kiosk`). Shell per platform (Tauri, Kotlin, Browser) hanya mengimplementasikan adaptor tipis.

## DEC-002: Desktop Shell Tauri 2 (Rust)
- **Konteks**: AN-09 dan AGENTS.md menetapkan Tauri 2 sebagai stack utama desktop untuk menghemat memori (<150 MB) dan ukuran binary dibandingkan Electron.
- **Keputusan**: Menggunakan Tauri 2 dengan Rust untuk TLS pinning sertifikat CA internal, penyimpanan kunci privat ECDSA P-256 yang aman, dan protokol kustom penayangan aset lokal.

## DEC-003: Autoplay Audio HDMI & Screen Pinning
- **Konteks**: Sesuai aturan keras §8, seluruh layar menayangkan audio lewat HDMI tanpa interaksi sentuh.
- **Keputusan**: Mengonfigurasi WebView Android dengan `mediaPlaybackRequiresUserGesture = false` dan screen pinning `startLockTask()`, serta pengaturan kiosk fullscreen di desktop shell.
