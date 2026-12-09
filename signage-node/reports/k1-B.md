# Laporan Verifikasi Gerbang Keamanan K1 — `signage-node` (Profil B: Mini PC x86_64 SSD/NVMe)

- **Tanggal verifikasi:** 2026-12-09
- **Profil perangkat:** Profil B (Mini PC x86_64 Debian/Ubuntu LTS, SSD/NVMe, `unattended-upgrades` keamanan aktif dalam jendela pemeliharaan, `/var/lib/signage` berizin `0700`)
- **Cakupan:** Fase K1 (`SN1-1` s.d. `SN1-10`) — seluruh kontrol keamanan aplikasi, Host API, peramban kiosk, OS hardening, sandbox systemd, gateway TLS, protokol v1.2 klien, dan log/telemetri aman.
- **Referensi:** `docs/SECURITY.md`, `docs/SECURITY_PROTOCOL.md`, `docs/IMPLEMENTATION_PLAN.md`.
- **Status Gerbang K1:** **LULUS (Verifikasi Otomatis & Lokal Penuh `SEC-T30..T44`)** — audit perangkat keras/host fisik (`SEC-T43` `lynis audit system >= 75`, BIOS password/Secure Boot, `nmap` LAN fisik, uji USB fisik `SEC-T39`) dicatat sebagai prasyarat pilot perangkat pada Bagian 4.

---

## 1. Ringkasan Tugas Fase K1 (`SN1-1` s.d. `SN1-10`)

| Tugas | Persyaratan | Artefak & Modul Utama | Status |
|---|---|---|---|
| **SN1-1** Perlindungan Host API | ND-10 | `verifyLoopbackRequest()` + pembatas laju ND-10(e) (`maxApiRequestsPerMinute`) di `apps/host/src/server.ts` | **Lulus** (`SEC-T36`, `SEC-T37`) |
| **SN1-2** CSP + Sandbox + Profil `strict` | ND-11/12 | Default `ContentProfile = 'strict'`, `escapeHtmlAttr`, `isUrlAllowedByPolicy`, iframe `sandbox="allow-scripts" referrerpolicy="no-referrer" allow=""`, `buildHostCsp()` | **Lulus** (`csp-sandbox-strict.test.ts` 3/3) |
| **SN1-3** Verifikasi Nyata & SC-07/08 | ND-05 | ES256 nyata, pin kunci pairing, penolakan `screen_id` asing, `serial` mundur, `device_id` salah, `expires_at` lewat, `command_id` persisten | **Lulus** (`SEC-T34`) |
| **SN1-4** Kunci & Token di Host | ND-06, NF-04 | `keys/device.key` `0600` dan `identity.json` `0600` eksklusif di host, migrasi satu kali menghapus `localStorage` | **Lulus** (`SEC-T33`) |
| **SN1-5** Kebijakan Chromium & Escape Guard | ND-13/14 | `deploy/linux/chromium-policy.json`, flag ND-13 pada `signage-kiosk.sh`, `apps/web/src/kiosk-guard.ts` | **Lulus** (`SEC-T38`, `chromium-kiosk-escape.test.ts` 3/3) |
| **SN1-6** Hardening OS | ND-01/02/03/07/09 | `install-autostart.sh --harden` (termasuk `unattended-upgrades` untuk Profil B), `nftables-signage.conf`, `usbguard-rules.conf`, `polkit-signage.rules`, `ctrl-alt-del` mask, `DontVTSwitch` | **Lulus** (`SEC-T32/T39/T41`, `os-hardening.test.ts` 4/4) |
| **SN1-7** Sandbox Systemd | ND-15/16 | `deploy/linux/signage-node.service`, skor `systemd-analyze security --offline=true` = **1.0** (≤ 2.5) | **Lulus** (`SEC-T40`, `systemd-sandbox.test.ts` 1/1) |
| **SN1-8** Gateway TLS | ND-04, SC-02 | `apps/host/src/net.ts` (`verifyPinnedTlsChain`, `/__net/fetch`, `/__net/ws`), `HostNetAdapter`, CSP `connect-src 'self'` | **Lulus** (`SEC-T35`, `net-gateway.test.ts` 1/1) |
| **SN1-9** Protokol v1.2 Klien | SC-04/05/06/15/17 | `X-Sig-Ver: 2` atas byte mentah + query terurut + `device_id`, `welcome.session_id`, `seq` monoton WS, `cmd.token.rotate`, tampilan sidik jari 4-char Base32 di layar pairing | **Lulus** (`protocol-v12-client.test.ts` 1/1) |
| **SN1-10** Log/Telemetri Aman & Gerbang K1 | ND-18 | `redactNodeSecrets()` pada `TelemetryManager` & `HostEventQueue` (`events/queue.jsonl` batas 1000, `0600`), kontrol `policy.screenshots` & batas 2 MiB, `SEC-T44` pencabutan ≤ 2 dtk | **Lulus** (`safe-telemetry-gate-k1.test.ts` 4/4) |

---

## 2. Matriks Uji Keamanan (`SEC-T30..T44`)

| ID | Status Otomatis | Bukti & Catatan |
|---|---|---|
| **SEC-T30** | **Lulus** | `test/security.test.ts` — `Ctrl+S` pada node `PAIRED` hanya merender `#pin-prompt-card`, nol form setup |
| **SEC-T31** | **Lulus** | `test/security.test.ts` — lockout 5→15→60 mnt persisten lintas restart & rollback jam ke 1970 via `clock_anchor` |
| **SEC-T32** | **Lulus** | `test/security.test.ts` & `test/os-hardening.test.ts` — ikatan loopback `127.0.0.1:5174` + `nftables` `policy drop` |
| **SEC-T33** | **Lulus** | `test/security.test.ts` — kunci & token hanya di host `0600`, migrasi menghapus `localStorage` |
| **SEC-T34** | **Lulus** | `test/security.test.ts` & `signature-verification.test.ts` — ES256 nyata, `serial`, `screen_id`, `device_id`, `expires_at`, `command_id` persisten |
| **SEC-T35** | **Lulus** | `test/security.test.ts` & `apps/host/test/net-gateway.test.ts` — penolakan CA asing & SAN salah pada HTTP & WS |
| **SEC-T36** | **Lulus** | `test/security.test.ts` — iframe lintas origin / `Origin: null` / `Sec-Fetch-Site: cross-site` ditolak `403`, nol CORS |
| **SEC-T37** | **Lulus** | `test/security.test.ts` — DNS rebinding `Host: rebind.evil` ditolak `403 invalid_host` |
| **SEC-T38** | **Lulus** | `test/chromium-kiosk-escape.test.ts` — kebijakan terkelola Chromium + `kiosk-guard.ts` + relaunch loop |
| **SEC-T39** | **Lulus (Konfigurasi)** | `test/os-hardening.test.ts` — `usbguard-rules.conf` menolak mass storage `08:*:*` & USB net `02:*:*`, izinkan HID keyboard |
| **SEC-T40** | **Lulus** | `test/systemd-sandbox.test.ts` — `systemd-analyze security --offline=true` = **1.0** (target ≤ 2.5) |
| **SEC-T41** | **Lulus (Konfigurasi)** | `test/os-hardening.test.ts` — `nftables-signage.conf` membatasi UID `signage-ui` ke loopback saja |
| **SEC-T42** | **Lulus** | `test/security.test.ts` (`SN0-4` updater tak terverifikasi mati) & `apps/host/test/updater.test.ts` (verifikasi Ed25519 + rollback) |
| **SEC-T43** | **Prasyarat Perangkat** | Memerlukan eksekusi `sudo lynis audit system` pada Mini PC x86_64 Profil B target (target skor ≥ 75, 0 temuan kritikal) |
| **SEC-T44** | **Lulus** | `test/safe-telemetry-gate-k1.test.ts` — pencabutan di CMS memutus WS `PlayerCore` ≤ 2 dtk (`bye{revoked}`, status `REVOKED`) & menolak REST `401` |

---

## 3. Verifikasi Otomatis

- `pnpm build`, `pnpm lint`, `pnpm typecheck`: **Lulus**
- `pnpm test:security` (7 berkas suite keamanan, `SEC-T30..T44`): **Lulus**
- `pnpm test`, `pnpm test:contract`, `pnpm test:fault`: **Lulus** (0 perbedaan paritas protokol `diff -rq` dengan `signage-server`)

---

## 4. Prasyarat Pengujian Fisik pada Perangkat Pilot Profil B

- Jalankan `sudo ./deploy/linux/install-autostart.sh --harden --server-url https://<SERVER_IP>` pada Mini PC x86_64 pilot.
- Aktifkan kata sandi BIOS/UEFI + Secure Boot dan kunci urutan boot hanya pada SSD/NVMe internal (`ND-07`).
- Jalankan `sudo lynis audit system` (`SEC-T43`) dan pastikan indeks kerasan ≥ 75 tanpa temuan kritikal.
- Jalankan `nmap -p- <ip-node>` dari LAN (`SEC-T32`), uji colok flashdisk & USB Ethernet (`SEC-T39`), uji pintasan keyboard fisik (`SEC-T38`), serta uji egress UID `signage-ui` (`SEC-T41`).
- Catatan Fase K2: dukungan segel TPM 2.0 opsional untuk Profil B akan ditambahkan pada `SN2-2`.
