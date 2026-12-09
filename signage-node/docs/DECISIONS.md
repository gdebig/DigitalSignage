# Keputusan Arsitektur & Implementasi (ADR) — signage-node

## DEC-001: Arsitektur Player Core & Antarmuka Adaptor *(tetap)*
Seluruh logika bisnis di `packages/player-core` (TypeScript), berkomunikasi hanya melalui adaptor berantarmuka tetap (`Net`, `KeyStore`, `Storage`, `DeviceInfo`, `Kiosk`, dan `DisplayPower` bila F2). Shell per platform hanya mengimplementasikan adaptor tipis.

## DEC-002: Desktop Shell Tauri 2 (Rust) *(ditunda oleh DEC-004)*
Tauri 2 tetap menjadi opsi desktop (Windows/macOS). Pada fase v2.1.0 tidak dikembangkan.

## DEC-003: Autoplay Audio HDMI & Screen Pinning *(tetap)*
Android: `mediaPlaybackRequiresUserGesture=false` + `startLockTask()`. Desktop/Linux: autoplay tanpa gestur lewat flag peramban.

## DEC-004: Shell Linux Kiosk = node-host + Chromium (menggantikan prioritas Tauri) — DISETUJUI 2026-12-01
- **Konteks**: Audit kode (SDD §11) menunjukkan satu-satunya mode yang berjalan adalah web player lewat Vite dev server; `main.rs` Tauri tidak punya gelung pemulihan dan variabel GPU spesifik mesin. Target prioritas: Raspberry Pi 4/5 dan mini PC x86 Linux.
- **Keputusan**: Dibuat `apps/host` (Node.js) sebagai shell Linux Kiosk yang mengimplementasikan adaptor `KeyStore`, `Storage`, `DeviceInfo`, dan kemudian `Net`, serta Chromium kiosk dikelola systemd. `player-core` tidak berubah. Tauri/Android dipertahankan di repo tetapi ditunda.
- **Konsekuensi**: Tidak perlu Rust toolchain di perangkat Pi; dependensi sistem cukup Node.js 22 + Chromium.

## DEC-005: Amandemen aturan "tanpa listener masuk" — DISETUJUI
Host membuka listener **hanya** di `127.0.0.1:5174`. Aturan diubah menjadi "outbound-only ke jaringan; loopback diizinkan". Diuji: `ss -ltnp` tidak menampilkan alamat selain loopback (uji T-27).

## DEC-006: Identitas tidak pernah dihapus otomatis; perilaku D-1/D-2 — DISETUJUI
Lihat `PROTOCOL_CONTRACT.md` §10. `device_not_found` → lanjut memutar cache + pair ulang manual; `device_revoked` → hentikan tayangan, layar netral berlogo, identitas disimpan.

## DEC-007: Kunci dan penandatanganan di host — DISETUJUI (penyempurnaan SDD §12.3)
Kunci ECDSA P-256 dibuat dan disimpan host (`0600`); halaman meminta tanda tangan lewat `POST /__sign` pada loopback. `identity.json` ditulis atomik dengan cadangan `.bak`. Jalur WebCrypto/`localStorage` hanya untuk mode pengembangan (`adapters/web.ts`) dan harus menampilkan peringatan.

## DEC-008: Dua profil perangkat A (Raspberry Pi 4/5) dan B (mini PC x86) — DISETUJUI
Basis perangkat lunak sama. Profil A memakai root read-only (overlay) dengan partisi `SIGNAGE_DATA`; profil B boleh root biasa. Penerimaan wajib lulus pada keduanya.

## DEC-009: PIN untuk setup dan profil konten `strict` — DISETUJUI 2026-12-02
Setup/pergantian server/keluar kiosk pada node `PAIRED` wajib PIN dengan penghitung persisten. Konten web/YouTube nonaktif secara bawaan (profil `strict`); `web-enabled` per layar oleh Admin dan tercatat audit.

## DEC-010: Isolasi dua pengguna dan egress per-UID — DISETUJUI
`signage` (host, egress hanya ke server) dan `signage-ui` (Chromium, loopback saja pada profil strict); aturan `nftables` per-UID + `IPAddressDeny/Allow` di unit host.

## DEC-011: Updater nonaktif sampai verifikasi minisign tersedia — DISETUJUI
Lihat ND-17; diaktifkan setelah SK2-1/SN2-1.

## DEC-012: Mode LAN HTTP bawaan (`SECURE_CONNECTION=0`) — DISETUJUI 2026-12-09
- **Konteks**: Pada instalasi jaringan LAN lokal terisolasi, operator sering menjalankan komunikasi `signage-node` ↔ `signage-server` melalui `http://` biasa tanpa mendirikan PKI/HTTPS terlebih dahulu.
- **Keputusan**: Variabel `SECURE_CONNECTION` dibuat **`0` secara bawaan** pada `signage-node` dan `signage-server`:
  - Saat `SECURE_CONNECTION=0`: skema `http://` diizinkan pada setup UI, gateway host (`apps/host/src/net.ts`), provisioning (`signage-node.json` / `node.env`), dan `install-autostart.sh`, dengan `CA_FINGERPRINT` bersifat opsional (boleh dikosongkan). Tanda tangan kriptografis pesan (`X-Sig-Ver: 2`, manifest & perintah ES256) tetap aktif penuh.
  - Apabila URL menggunakan `https://` (atau `SECURE_CONNECTION=1` diaktifkan): `CA_FINGERPRINT` (SHA-256 64 karakter hex) **tetap wajib** dan verifikasi rantai TLS + SAN (`verifyPinnedTlsChain`) berjalan fail-closed.
- **Konsekuensi**: Kemudahan pemasangan cepat di LAN lokal; peningkatan ke TLS 1.3 + CA pinning penuh cukup mengubah `SECURE_CONNECTION=1` dan mengisi `CA_FINGERPRINT`.
