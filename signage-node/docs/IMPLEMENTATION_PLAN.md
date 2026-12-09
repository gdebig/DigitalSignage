# IMPLEMENTATION_PLAN — signage-node

Kerjakan **berurutan**; **Fase K0 (keamanan kritis) lebih dulu**. Satu tugas = satu PR/commit. Tandai `[x]` setelah kriteria selesai terpenuhi dan `pnpm lint && pnpm typecheck && pnpm test && pnpm test:contract` hijau. Rujukan temuan (N-xx) ada di SDD v2.1.0 §11. **Kerjakan tugas server S0-* terlebih dulu atau paralel** (lihat `signage-server/docs/IMPLEMENTATION_PLAN.md`); node memerlukan kode galat `code` dari server, tetapi harus tetap kompatibel dengan server lama (401 tanpa `code` → `transient`).

Konvensi: *Berkas* = yang diubah/ditambah; *Selesai bila* = kriteria yang dapat diuji.

---

## Fase K — Keamanan (rincian: `SECURITY.md`, `SECURITY_PROTOCOL.md`)

> Pasangan server: `SK0-*` harus selesai lebih dulu agar node tidak terhubung ke server yang rute CMS-nya terbuka.

### K0 — Penutupan celah kritis (kerjakan bersama/ sebelum Fase 0)
- [x] **SN0-1 Setup di belakang PIN** (NF-01, ND-08): pada node `PAIRED`, `Ctrl+S`/setup/keluar kiosk menampilkan prompt PIN dan **tidak merender** formulir sebelum PIN benar; penghitung dan waktu kunci dipersist (pakai `clock_anchor`). Selesai bila: SEC-T30, SEC-T31 hijau.
  - **Rencana singkat SN0-1 (2026-12-03):**
    1. Tulis uji `SEC-T30` (`Ctrl+S`/setup pada node `PAIRED` hanya menampilkan prompt PIN dan TIDAK merender elemen `#setup-form-card` di DOM maupun mengubah konfigurasi sebelum PIN benar; ganti server butuh konfirmasi ganda) dan `SEC-T31` (5× PIN salah → terkunci 5 menit, lalu eskalasi 15 → 60 menit; simulasi cabut daya / instans baru + rollback jam dinding ke 1970 tetap terkunci karena penghitung & `clock_anchor` dipersist) pada `signage-node/test/security.test.ts` agar terbukti gagal lebih dulu (TDD Red).
    2. Perluas `ClockManager` (`packages/player-core/src/clock.ts`) dengan persistensi `clock_anchor` (`{ server_ms, saved_wall_ms }`) monotonik (`max(Date.now()+offset, anchor.server_ms)`) sehingga cabut daya tanpa RTC tidak dapat memundurkan waktu.
    3. Perluas `LockManager` (`packages/player-core/src/lock.ts`): persistensi `pin_lock_state` (`failedAttempts`, `lockoutTier`, `lockedUntilMs`) lewat `StorageAdapter` + `ClockManager`, jadwal penguncian `5 → 15 → 60` menit (ND-08), perbandingan hash waktu-konstan, dan fail-closed bila `requirePin=true` tanpa verifier.
    4. Buat kontroler `SetupGuard` (`packages/player-core/src/setup-guard.ts`) dan sambungkan ke `PlayerCore`, `apps/web/index.html`, dan `apps/web/src/main.ts`: hapus markup statis `#setup-form-card` dari `index.html`, render dinamis hanya `#pin-prompt-card` saat node `PAIRED` menekan `Ctrl+S`/tombol setup, dan baru render `#setup-form-card` setelah PIN valid (+ konfirmasi ganda untuk ubah server/reset).
    5. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo, tandai `[x]`, dan commit `SN0-1`.
- [x] **SN0-2 Hanya `https://`** (NF-03, ND-04): hentikan fallback `http://`; `ca_fingerprint` wajib; tolak input tanpa skema atau `http://` kecuali `SIGNAGE_ALLOW_INSECURE=1` (hanya build dev). Selesai bila: uji unit input setup (≥ 8 kasus) hijau.
  - **Rencana singkat SN0-2 (2026-12-03):**
    1. Tulis uji unit & keamanan `SN0-2` (≥ 10 kasus: tolak URL kosong, tanpa skema `signage.local`/`192.168.1.10:3000`, `http://` di produksi, `http://` walau `SIGNAGE_ALLOW_INSECURE=1` pada build non-dev, skema non-HTTP `javascript:`/`file:`, kredensial di URL, `ca_fingerprint` kosong/tidak valid/penanda-tempat SHA-256 kosong; izinkan `https://` + SHA-256 64 hex valid dan `http://` hanya saat `isDevBuild=true && allowInsecure=true`; serta uji statis `apps/web/src/main.ts` tanpa fallback `http://`) pada `signage-node/test/security.test.ts` agar terbukti gagal lebih dulu (TDD Red).
    2. Buat modul `packages/player-core/src/setup-validation.ts` (`validateServerUrl`, `validateCaFingerprint`, `validateSetupInput`) dan ekspor dari `@signage/player-core`.
    3. Perbarui `apps/web/src/main.ts` & `apps/web/vite.config.ts`: hapus fallback `http://`, tambahkan input wajib `#setup-ca-fingerprint`, gunakan `validateSetupInput()` dengan `isDevBuild: import.meta.env.DEV` dan `SIGNAGE_ALLOW_INSECURE=1` hanya pada mode development, lalu simpan `caFingerprint` ke konfigurasi node.
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, tandai `[x]`, dan commit `SN0-2`.
- [x] **SN0-3 Ikat loopback** (NF-05, ND-02): `start:prod` dan `vite.config.ts` memakai `127.0.0.1`; hapus `host: true`; dokumentasikan bahwa dev server tidak untuk produksi. Selesai bila: SEC-T32 hijau (tidak ada port terbuka dari LAN). *(Menyatu dengan N0-6.)*
  - **Rencana singkat SN0-3 (2026-12-03):**
    1. Tulis uji `SEC-T32` di `signage-node/test/security.test.ts` lebih dulu (TDD Red): pastikan `apps/web/vite.config.ts` tidak memuat `host: true` / `0.0.0.0` dan menetapkan `host: '127.0.0.1'` pada `server` & `preview`, pastikan `package.json` `start:prod` dan `apps/web/package.json` mengikat `127.0.0.1` (bukan `--host` kosong), pastikan `README.md` mendokumentasikan bahwa Vite dev/preview server bukan untuk produksi, serta uji live binding alamat socket `vite preview` agar terbukti hanya mengikat `127.0.0.1` (tidak terbuka ke LAN).
    2. Perbarui `apps/web/vite.config.ts`, `package.json`, `apps/web/package.json`, dan `README.md` (peringatan dev/preview bukan untuk produksi dan hanya mengikat loopback `127.0.0.1`).
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, tandai `[x]`, dan commit `SN0-3`.
- [x] **SN0-4 Updater tetap mati** (NF-08, ND-17): pastikan tidak ada pemanggilan pembaruan otomatis; uji statis (`grep`/uji unit) yang gagal bila ada.
  - **Rencana singkat SN0-4 & Gerbang K0 Node (2026-12-03):**
    1. Tulis uji statis `SN0-4` (`SEC-T42` fase nonaktif) di `signage-node/test/security.test.ts` lebih dulu (TDD Red): memindai seluruh berkas kode & konfigurasi `apps/` dan `packages/` agar gagal jika ditemukan `plugins.updater` di `tauri.conf.json`, dependensi `tauri-plugin-updater` di `Cargo.toml`, atau pemanggilan `/updates/`, `tauri_plugin_updater`, `@tauri-apps/plugin-updater`, maupun `checkUpdate`.
    2. Hapus blok `plugins.updater` (termasuk `pubkey` tiruan & endpoint `/updates/...`) dari `apps/desktop/src-tauri/tauri.conf.json` serta hapus `tauri-plugin-updater` dari `apps/desktop/src-tauri/Cargo.toml`; arahkan `devUrl`/`target_url` ke `http://127.0.0.1:5174`.
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node` dan `signage-server`, susun `signage-node/reports/k0.md`, tandai `SN0-4` `[x]`, dan commit.
**Gerbang K0 node:** SEC-T30..T32 hijau.

### K1 — Pengerasan penuh (menyatu dengan Fase 1)
- [x] **SN1-1 Perlindungan Host API** (ND-10): `Host`/`Origin`/`Sec-Fetch-Site`/token per-boot; uji iframe asing dan DNS rebinding (SEC-T36/T37). *(Bagian N1-1.)*
  - **Rencana singkat SN1-1 (2026-12-09):**
    1. Tulis uji `SEC-T36` (iframe lintas-origin / `Origin: null` / `Sec-Fetch-Site: cross-site` memanggil `/__sign` dan `/__state/identity` ditolak `403` tanpa header CORS), `SEC-T37` (DNS rebinding via soket HTTP mentah `Host: rebind.evil:<port>` ditolak `403 invalid_host`), dan pembatas laju ND-10(e) (`maxHostApiRequestsPerMinute` → `429`) di `signage-node/test/security.test.ts` (TDD Red).
    2. Tambahkan pembatas laju ringan per-jendela (`maxApiRequestsPerMinute`) di `apps/host/src/server.ts` untuk rute `/__*` sensitif (ND-10(e)) sambil mempertahankan penjagaan `Host`/`Origin`/`Sec-Fetch-Site`/`X-Signage-Host` (`verifyLoopbackRequest`).
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `SN1-1` `[x]`, dan commit `SN1-1`.
- [x] **SN1-2 CSP + sandbox + profil strict** (ND-11/12): header CSP dari host; iframe `sandbox="allow-scripts"`; sanitasi; profil `strict` bawaan, `web-enabled` per layar.
  - **Rencana singkat SN1-2 (2026-12-09):**
    1. Tulis uji `packages/player-core/test/csp-sandbox-strict.test.ts` lebih dulu (TDD Red): (a) profil bawaan `strict` menolak item `web` dan `youtube` (memanggil `onRenderError` dengan `web_disabled_in_strict_profile` & mengembalikan `fallback.html`); (b) profil `web-enabled` hanya mengizinkan URL `https://` yang cocok `policy.domain_allowlist` (menolak `javascript:`, `file:`, `http://`, dan domain asing), meng-escape atribut HTML secara aman, dan merender iframe dengan `sandbox="allow-scripts"` (tanpa `allow-same-origin`/`allow-top-navigation`/`allow-popups`/`allow-forms`), `referrerpolicy="no-referrer"`, serta `allow=""`; (c) host `buildHostCsp()` dan respons `GET /` memancarkan header CSP ND-11 (`connect-src 'self'`, `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`, `frame-src 'self'` pada profil `strict`).
    2. Perbarui `packages/player-core/src/renderer.ts` (`ContentProfile`, `escapeHtmlAttr`, `isUrlAllowedByPolicy`, penegakan profil `strict` bawaan vs `web-enabled`, atribut sandbox ketat) dan ekspor lewat `packages/player-core/src/index.ts`; perbarui `apps/host/src/server.ts` dengan `buildHostCsp()` ber-`base-uri 'none'` & `frame-src 'self'`.
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `SN1-2` `[x]`, dan commit `SN1-2`.
- [x] **SN1-3 Verifikasi nyata dan aturan SC-07/08** (ND-05): ES256, pin kunci, `serial`, `screen_id`, audiens, kedaluwarsa, `command_id` persisten (JSONL di host); uji SEC-T34. *(Memperluas N1-5.)*
  - **Rencana singkat SN1-3 (2026-12-09):**
    1. Lengkapi uji `SEC-T34` di `test/security.test.ts` mencakup penolakan `screen_id` tidak cocok dan persistensi `command_id` lintas restart host (memperluas implementasi `N1-5` pada `packages/player-core/src/signer.ts`).
    2. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `SN1-3` `[x]`, dan commit.
- [x] **SN1-4 Kunci dan token di host** (ND-06, NF-04): hapus kunci/token dari `localStorage`; migrasi sekali; SEC-T33. *(Bagian N1-1.)*
  - **Rencana singkat SN1-4 (2026-12-09):**
    1. Tambahkan uji `SEC-T33` eksplisit di `test/security.test.ts` memverifikasi: kunci privat ECDSA (`keys/device.key` `0600`) tidak pernah meninggalkan host (nol `d`/PEM pada `/__key/public` dan `localStorage`), `identity.json` berizin `0600`, dan migrasi satu kali `migrateLegacyLocalStorageToHost()` menghapus kunci & token dari `localStorage` (memperluas `N1-1`).
    2. Jalankan `test:security` & suite penuh `signage-node`, tandai `SN1-4` `[x]`, dan commit.
- [x] **SN1-5 Kebijakan Chromium dan escape test** (ND-13/14): berkas kebijakan terkelola; flag; tanpa `--no-sandbox`/debug TCP; relaunch loop; SEC-T38.
  - **Rencana singkat SN1-5 (2026-12-09):**
    1. Tulis uji `test/chromium-kiosk-escape.test.ts` (`SEC-T38`) lebih dulu (TDD Red): (a) validasi `deploy/linux/chromium-policy.json` memuat seluruh kebijakan ND-13 (`URLBlocklist` termasuk `chrome://*`/`view-source:*`/`file://*`/`javascript:*`, `URLAllowlist: ["http://127.0.0.1:5174/*"]`, `DeveloperToolsAvailability: 2`, `ExtensionInstallBlocklist: ["*"]`, dll.); (b) validasi `deploy/linux/signage-kiosk.sh` memakai flag ND-13 (`--disable-pinch`, `--overscroll-history-navigation=0`, `--disable-features=Translate,InfobarForExtensionInstall`), bebas `--no-sandbox` dan `--remote-debugging-port`, serta tetap lolos `bash -n`; (c) uji unit `shouldBlockKioskShortcut()` & `installKioskEscapeGuard()` memblokir seluruh pintasan ND-14 (`F11`, `F12`, `Ctrl+L/T/N/W/Shift+N/Shift+I`, `Alt+F4`, `Ctrl+Alt+T`), klik kanan (`contextmenu`), dan drag-drop berkas/URL sambil tetap membiarkan `Ctrl+S` ditangani gerbang PIN ND-08.
    2. Buat `deploy/linux/chromium-policy.json`, tambahkan flag ND-13 pada `deploy/linux/signage-kiosk.sh`, buat `apps/web/src/kiosk-guard.ts`, dan pasang `installKioskEscapeGuard(document)` pada `apps/web/src/main.ts`.
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `SN1-5` `[x]`, dan commit `SN1-5`.
- [x] **SN1-6 Skrip hardening OS** (ND-01/02/03/07/09): `install-autostart.sh --harden`: user `signage`/`signage-ui`, polkit terbatas, `nftables` per-UID, `usbguard`, SSH mode pemeliharaan, `ctrl-alt-del` mask, VT lock; SEC-T32, T39, T41.
  - **Rencana singkat SN1-6 (2026-12-09):**
    1. Tulis uji `test/os-hardening.test.ts` (`SEC-T32/T39/T41`) lebih dulu (TDD Red): (a) validasi `deploy/linux/nftables-signage.conf` (`policy drop`, `signage` hanya ke server `443/tcp` + NTP `123/udp`, `signage-ui` hanya loopback — `SEC-T41`); (b) validasi `deploy/linux/usbguard-rules.conf` (izinkan HID keyboard `03:01:01`, tolak mass storage `08:*:*` & USB net `02:*:*` — `SEC-T39`); (c) validasi `deploy/linux/polkit-signage.rules` (hanya `signage-node.service` & `reboot` untuk `signage-ui`); (d) uji `install-autostart.sh --harden --server-url https://10.0.0.5 --dry-run` (user `signage` & `signage-ui` `/usr/sbin/nologin`, kebijakan Chromium terkelola, `nftables`, `usbguard`, `polkit`, `ctrl-alt-del.target` mask, `DontVTSwitch`, `unattended-upgrades`, dan `--overlay` tetap langkah terakhir).
    2. Buat `deploy/linux/nftables-signage.conf`, `deploy/linux/usbguard-rules.conf`, dan `deploy/linux/polkit-signage.rules`; perluas `deploy/linux/install-autostart.sh` dengan opsi `--harden`.
    3. Jalankan `bash -n`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `SN1-6` `[x]`, dan commit `SN1-6`.
- [x] **SN1-7 Sandbox systemd** (ND-15/16): direktif di Lampiran A; `systemd-analyze security` ≤ 2.5 (SEC-T40).
  - **Rencana singkat SN1-7 (2026-12-09):**
    1. Tulis uji `test/systemd-sandbox.test.ts` (`SEC-T40`) lebih dulu (TDD Red): verifikasi seluruh direktif ND-15 (`PrivateDevices=true`, `DeviceAllow=/dev/cec0 rw`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectKernelLogs=true`, `ProtectControlGroups=true`, `ProtectClock=true`, `ProtectHostname=true`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `RestrictNamespaces=true`, `LockPersonality=true`, `RestrictSUIDSGID=true`, `CapabilityBoundingSet=`, `SystemCallFilter=@system-service`, `SystemCallArchitectures=native`, `UMask=0077`, `ProtectHome=true`, `IPAddressDeny=any`), lulus `systemd-analyze verify`, serta skor eksposur nyata `systemd-analyze security --offline=true` ≤ `2.5`!
    2. Perketat `deploy/linux/signage-node.service` sesuai Lampiran A / ND-15 (mempertahankan `ReadWritePaths=/var/lib/signage`, `ProtectSystem=strict`, `WatchdogSec=60`, `Type=notify`, dan `MemoryDenyWriteExecute=false` untuk V8 JIT).
    3. Jalankan `test/systemd-sandbox.test.ts`, `test/deploy-linux.test.ts`, `apps/host/test/watchdog.test.ts`, `lint`, `typecheck`, `test:security`, tandai `SN1-7` `[x]`, dan commit `SN1-7`.
- [x] **SN1-8 Gateway TLS** (ND-04, SC-02): verifikator rantai ke `ca_fingerprint` + SAN di host; `connect-src 'self'`; SEC-T35. *(Memperluas N1-10.)*
  - **Rencana singkat SN1-8 (2026-12-09):**
    1. Verifikasi lengkap `apps/host/src/net.ts` (`PinnedCaHttpsAgent`, `verifyPinnedTlsChain`, `/__net/fetch`, `/__net/ws`), `HostNetAdapter`, CSP `connect-src 'self'`, `apps/host/test/net-gateway.test.ts`, dan `SEC-T35` di `test/security.test.ts` (diimplementasikan di `N1-10`).
    2. Jalankan `test:security` & suite penuh `signage-node`, tandai `SN1-8` `[x]`, dan commit.
- [x] **SN1-9 Protokol v1.2 klien** (SC-04/05/06/15/17): tanda tangan v2 (byte mentah, query, device id), `seq`, `session_id`, `cmd.token.rotate`, tampilan sidik jari pairing.
  - **Rencana singkat SN1-9 (2026-12-09):**
    1. Tulis uji `packages/player-core/test/protocol-v12-client.test.ts` lebih dulu (TDD Red): (a) `SignerManager.buildSignedRestHeaders()` mengirim `X-Sig-Ver: 2` dengan tanda tangan `formatRestStringToSignV2` atas byte mentah + query terurut + `device_id` dan diterima `signage-server` bahkan saat `SIG_V1_DEPRECATION_DATE` sudah lewat (v1 ditolak); (b) `ConnectionManager` menangkap `welcome.session_id`, menyetel `sig_ver: 2`, dan melampirkan `seq` monoton (`1, 2, 3, ...`) pada setiap pesan WS node→server; (c) `CommandHandler` + `PlayerCore` mengeksekusi perintah bertanda tangan `cmd.token.rotate` (memperbarui token di `SignerManager` + menyimpan ke `storage` + mengonfirmasi ke server sehingga token lama langsung ditolak); (d) `SignerManager.getKeyFingerprint()` & UI pairing menampilkan sidik jari 4 karakter Base32 yang cocok dengan `key_fingerprint` dari server.
    2. Perbarui `packages/player-core/src/signer.ts` (`sigVersion` default `2`, `setSigVersion()`, `setDeviceToken()`, `getKeyFingerprint()`, `formatRestStringToSignV2`), `connection.ts` (`sessionId`, `getSessionId()`, `outgoingSeq` monoton pada `sendWsMessage`), `command.ts` (`cmd.token.rotate` + `onTokenRotate`), `player.ts` (handler rotasi token & konfirmasi `/api/v1/player/check`), serta `apps/web/src/main.ts` (tampilkan sidik jari kunci 4 karakter pada layar pairing).
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `SN1-9` `[x]`, dan commit `SN1-9`.
- [x] **SN1-10 Log/telemetri aman** (ND-18): redaksi, screenshot terkontrol (`policy.screenshots`), antrean event di host.
  - **Rencana singkat SN1-10 (2026-12-09):**
    1. Tulis uji `test/safe-telemetry-gate-k1.test.ts` lebih dulu (TDD Red): (a) `redactNodeSecrets()` menyensor token perangkat (`dev_tok_*`), `X-Signage-Host`, `Authorization`, PIN, kunci privat (`BEGIN PRIVATE KEY` / JWK `d`), dan parameter URL `?token=` pada `TelemetryManager.recordEvent()` maupun `HostEventQueue.enqueue()` (`events/queue.jsonl` batas 1000, izin `0600`); (b) `policy.screenshots === false` mematikan `cmd.screenshot` pada `PlayerCore` (tidak memanggil capture/upload) serta menolak unggahan screenshot > 2 MiB; (c) `SEC-T44` pencurian node: pencabutan di `signage-server` nyata memutus WS `PlayerCore` ≤ 2 dtk (`bye{revoked}`), menghentikan scheduler (`REVOKED`), dan menolak kontak berikutnya; (d) keberadaan laporan Gerbang K1 (`reports/k1-A.md`, `reports/k1-B.md`) dan cakupan penuh `pnpm test:security`.
    2. Tambah field opsional `screenshots?: boolean` pada `Policy` & `policySchema` (identik di kedua repo); buat `packages/player-core/src/redaction.ts` (`redactNodeSecrets`) dan pakai di `TelemetryManager` serta `HostEventQueue`; tegakkan `policy.screenshots` dan batas 2 MiB di `PlayerCore` (`onScreenshot`).
    3. Perluas skrip `test:security` di `signage-node/package.json` mencakup seluruh suite `SEC-T30..T44`, susun `signage-node/reports/k1-A.md` & `signage-node/reports/k1-B.md`, jalankan verifikasi penuh di kedua repo + `diff -rq`, tandai `SN1-10` `[x]`, dan commit.
**Gerbang K1 node:** SEC-T30..T44 hijau pada profil A dan B; `lynis` ≥ 75; `reports/k1-<profil>.md`.

### K2
- [x] **SN2-1 Updater terverifikasi** (ND-17): minisign dengan kunci tertanam, anti-downgrade, rollback; pasangan SK2-1.
  - **Rencana singkat SN2-1 (2026-12-09):**
    1. Tulis uji `apps/host/test/verified-updater-k2.test.ts` (`SEC-T42`) lebih dulu (TDD Red): (a) integrasi end-to-end dengan `signage-server` `SK2-1` (mode public-key-only): mengunduh rilis bertanda tangan luring, memverifikasi dengan kunci publik tertanam di node (menolak kunci asing/server terkompromi), menegakkan `min_version` (`1.2.0 < 1.5.0` ditolak), menunda di luar jendela pemeliharaan (`02:00–04:00`), dan memasang atomik di dalam jendela pemeliharaan; (b) mengizinkan rollback bertanda tangan (`rollback: true`) sementara menolak downgrade biasa; (c) memverifikasi interval cek 6 jam ber-jitter (`computeNextUpdateCheckMs`) dan dukungan verifikasi format minisign Ed25519 (`verifyMinisignEd25519`).
    2. Perluas `apps/host/src/updater.ts`: sertakan `min_version` & `rollback` dalam payload kanonik `verifySignedReleaseBundle`, tambahkan pengecekan `min_version` & izin `rollback` bertanda tangan pada `applyRelease()`, tambahkan `verifyMinisignEd25519()`, `isWithinMaintenanceWindow()`, `computeNextUpdateCheckMs()`, dan `checkAndApplyFromFeed()` pada `LinuxReleaseUpdater` (tanpa mengaktifkan Tauri updater agar `SN0-4` tetap 100% hijau).
    3. Tambahkan `apps/host/test/verified-updater-k2.test.ts` ke `pnpm test:security` di `signage-node/package.json`, jalankan verifikasi penuh (`build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault`), tandai `SN2-1` `[x]`, dan commit `SN2-1`.
- [x] **SN2-2 TPM 2.0 (profil B, opsional)** (ND-06): segel kunci perangkat ke TPM.
  - **Rencana singkat SN2-2 (2026-12-09):**
    1. Tulis uji `apps/host/test/tpm2-sealing.test.ts` lebih dulu (TDD Red): (a) saat `/dev/tpmrm0` tidak tersedia (Profil A / tanpa TPM), `Tpm2KeySealer` melaporkan `mode: 'software', available: false` secara aman tanpa error; (b) saat TPM 2.0 tersedia (Profil B, via mock `tpm2-tools` runner), `sealKey()` memanggil `tpm2_createprimary` + `tpm2_create` + `tpm2_load`, menyimpan blob tersegel `0600` (`tpm-sealed.json`, `.pub`, `.priv`), menghapus plaintext `device.key` dari disk, dan `unsealKey()` memulihkan PEM ECDSA P-256 identik lewat `tpm2_unseal`; (c) menolak unseal bila metadata/hash integritas segel diubah (tampered).
    2. Buat `apps/host/src/tpm.ts` (`isTpm2Available`, `Tpm2KeySealer` dengan adapter CLI `tpm2-tools` tanpa shell injection + fallback software aman).
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `SN2-2` `[x]`, dan commit `SN2-2`.
- [x] **SN2-3 Uji penetrasi fisik** (kiosk escape, USB, kabel) dan laporan.
  - **Rencana singkat SN2-3 (2026-12-09):**
    1. Tulis uji `test/pentest-physical.test.ts` lebih dulu (TDD Red): memverifikasi konsistensi seluruh kontrol pertahanan fisik lintas berkas deploy & runtime (kiosk escape ND-13/14, kebijakan `usbguard-rules.conf` tolak mass storage & USB Ethernet, isolasi kabel/jaringan `nftables-signage.conf` + `signage-maintenance` auto-off 60 mnt, dan kelengkapan laporan `reports/pentest-physical.md`).
    2. Susun laporan lengkap `signage-node/reports/pentest-physical.md` yang memetakan vektor penyerang fisik `B1..B6` (`docs/SECURITY.md` §1 & §6), hasil verifikasi otomatis kontrol fisik/kiosk/USB/pencurian (`SEC-T30..T44`), serta prosedur uji lapangan fisik pada perangkat pilot Profil A & Profil B (enklosur terkunci, cabut-pasang kabel HDMI/LAN/daya, colok flashdisk & USB Ethernet, BIOS/Secure Boot, dan `signage-maintenance off`).
    3. Tambahkan `test/pentest-physical.test.ts` ke `pnpm test:security`, jalankan verifikasi penuh (`build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault`) di `signage-node` dan cek paritas protokol `diff -rq`, tandai `SN2-3` `[x]`, dan commit `SN2-3`.

## Fase 0 — Hotfix: node hidup sendiri dan tidak menghapus identitas

- [x] **N0-1 Fixture kontrak galat autentikasi** (`packages/protocol`, `tools/server-sim`)
  - Tambah tipe `AuthErrorBody {error, code, server_time}` dan enum `AuthErrorCode` ke `packages/protocol`; fixture JSON untuk tiap kode di kontrak §3; mode `server-sim`: `--fault clock_skew|device_not_found|device_revoked|nonce_reused`.
  - Selesai bila: `pnpm test:contract` memvalidasi fixture terhadap skema; `server-sim` dapat memicu tiap mode.
  - **Rencana singkat N0-1 (2026-12-03):**
    1. Verifikasi paritas `packages/protocol` (`AuthErrorCode`, `AuthErrorBody`, `HealthzResponse`, `fixtures/auth-errors.json`, `fixtures/healthz.json` — sudah disinkronkan identik pada `S0-1` dan lulus `pnpm test:contract` 11/11).
    2. Tulis uji `tools/server-sim/test/server-sim.test.ts` lebih dulu (TDD Red): parsing argumen CLI `--fault` (`clock_skew|device_not_found|device_revoked|nonce_reused|device_not_paired`) + `--port`, validasi respons tiap mode galat terhadap `authErrorBodySchema` + `X-Server-Time`, bootstrap jam via `GET /healthz` saat `clock_skew`, serta uji CLI proses nyata `node tools/server-sim/dist/index.js --fault ...`.
    3. Perbarui `tools/server-sim/src/index.ts` menambahkan `parseServerSimArgs()`, opsi `fault` + `setFault()`, endpoint `GET /healthz`, preHandler injeksi galat §3 pada rute `/api/v1/player/*`, dan binding default loopback `127.0.0.1` pada mode CLI.
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node` (dan pastikan paritas dengan `signage-server`), tandai `[x]`, dan commit `N0-1`.

- [x] **N0-2 Jam andal** (N-07; `packages/player-core/src/clock.ts`, `connection.ts`, `sync.ts`, `apps/web/src/main.ts`)
  - `ClockManager`: `bootstrapFromHealthz(serverUrl)`; `persistAnchor()`/`loadAnchor()` lewat `StorageAdapter` (`clock_anchor={server_ms, saved_wall_ms}`); `now() = max(Date.now()+offset, anchor.server_ms)`.
  - Panggil bootstrap sebelum request bertanda tangan pertama sesudah boot; simpan anchor tiap sinkron dan tiap 60 dtk.
  - Selesai bila: uji unit (jam sistem mundur 10 tahun tidak memundurkan `now()`); uji integrasi dengan `server-sim --fault clock_skew` (jam node +1 jam) berakhir tersambung.
  - **Rencana singkat N0-2 (2026-12-03):**
    1. Tulis uji `packages/player-core/test/clock.test.ts` lebih dulu (TDD Red): (a) uji unit jam sistem mundur 10 tahun tidak memundurkan `clock.now()` sesudah `persistAnchor`/`loadAnchor`; (b) `bootstrapFromHealthz()` membaca `X-Server-Time`/`timestamp` (termasuk status 503), memperbarui offset RTT midpoint, dan menyimpan `clock_anchor` (fail-safe saat offline); (c) persistensi berkala `clock_anchor` tiap 60 dtk; (d) uji integrasi `PlayerCore` dengan jam node +1 jam terhadap `server-sim --fault clock_skew` memanggil `/healthz` sebelum request bertanda tangan pertama dan berakhir tersambung dengan manifest aktif.
    2. Perbarui `packages/player-core/src/clock.ts` (`now()`, `bootstrapFromHealthz()`, `startPeriodicAnchorPersistence(storage, 60_000)`/`stopPeriodicAnchorPersistence()`), `packages/player-core/src/sync.ts` (sinkronisasi jam & simpan anchor dari `X-Server-Time` tiap sync), `packages/player-core/src/connection.ts` (simpan anchor pada `ack`/`welcome` & samakan satuan `hello.ts` ke detik sesuai Q-01), `packages/player-core/src/player.ts` (bootstrap `/healthz` sebelum request bertanda tangan pertama di `start()`, timer anchor 60 dtk, opsi `nowProvider`), serta `apps/web/src/main.ts` (panggil `guardClock.bootstrapFromHealthz` saat boot bila `serverUrl` tersedia).
    3. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, tandai `[x]`, dan commit `N0-2`.

- [x] **N0-3 Klasifikasi gagal-auth, hapus penghapusan identitas** (N-02; `sync.ts`, `connection.ts`, `main.ts`)
  - Implementasi `classifyAuthFailure()` (ARCHITECTURE §6). `clock_skew` → perbarui offset, ulangi 1×. `device_not_found`/`device_not_paired` → status `IDENTITY_UNKNOWN`, lencana, coba tiap 60 dtk 24 jam, event `identity_unknown` sekali. `device_revoked` → status `REVOKED`, layar netral. 401 tanpa `code` → `transient`.
  - **Hapus** `removeItem('player_config')` dan `keyStore.clearKeys()` dari `setOnDeviceUnpaired`. Pindahkan ke aksi "Pair ulang" operator (Ctrl+S) dan `cmd.reset`.
  - Selesai bila: uji `server-sim` untuk empat mode galat: identitas tetap utuh dalam semua kasus; cache terus tayang pada `clock_skew`/`device_not_found`; layar netral pada `device_revoked`.
  - **Rencana singkat N0-3 (2026-12-03):**
    1. Tulis uji `packages/player-core/test/auth-failure.test.ts` lebih dulu (TDD Red): (a) uji unit `classifyAuthFailure()` untuk seluruh kode §3 + `401` tanpa `code` + eskalasi `invalid_token` ke-3; (b) uji integrasi terhadap `server-sim` untuk 4 mode galat (`clock_skew`, `device_not_found`, `device_revoked`, `nonce_reused`) + `401` tanpa `code` + WS `bye{revoked}` dengan verifikasi `player_config` & kunci tetap utuh, cache tetap tayang pada `clock_skew`/`device_not_found`, event `identity_unknown`/`identity_revoked` tercatat sekali, dan status `REVOKED` menghentikan playback untuk layar netral; (c) verifikasi statis `apps/web/src/main.ts` tidak lagi memanggil `removeItem('player_config')` / `clearKeys()` pada jalur `setOnDeviceUnpaired`.
    2. Buat `packages/player-core/src/auth-failure.ts` (`classifyAuthFailure`, `AuthVerdict`, `AuthStatus`), ekspor lewat `packages/player-core/src/index.ts`, integrasikan pada `sync.ts` (retry 1× untuk `clock_skew`/`nonce_reused`, status `IDENTITY_UNKNOWN` + timer 60 dtk/24 jam + event sekali, status `REVOKED` + event sekali, tanpa menghapus identitas), `connection.ts` (tangani `bye{revoked}`), dan `player.ts` (`setOnAuthStatusChange`, hentikan scheduler pada `REVOKED`, hentikan timer sync pada `stop()`).
    3. Perbarui `apps/web/src/main.ts`: hapus `removeItem('player_config')` & `keyStore.clearKeys()` dari `setOnDeviceUnpaired`, pasang handler `setOnAuthStatusChange` (lencana `IDENTITY_UNKNOWN` tanpa hentikan cache; layar netral `REVOKED`), dan sediakan tombol eksplisit "Hapus Identitas & Pair Ulang" pada form Setup (Ctrl+S + PIN + konfirmasi ganda) selain `cmd.reset`.
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, tandai `[x]`, dan commit `N0-3`.

- [x] **N0-4 Koneksi ramah server** (N-06; `connection.ts`, `packages/protocol/src/constants.ts`)
  - Backoff 1→60 dtk jitter 20% (konstanta dari `constants`), jitter awal acak 0–15 dtk pada boot, hormati `Retry-After`, fallback polling tiap 30 dtk dipertahankan, coba WS lagi tiap 5 menit. Tutup soket lama saat membuat baru.
  - Selesai bila: uji unit jadwal backoff (deterministik dengan RNG injeksi); uji 50 klien simulasi menyebar ≥ 15 dtk.
  - **Rencana singkat N0-4 (2026-12-08):**
    1. Tulis uji `packages/player-core/test/connection.test.ts` lebih dulu (TDD Red): (a) uji unit jadwal backoff `1→60` dtk jitter ±20% (deterministik dengan RNG injeksi `0`, `0.5`, `1`) + override `Retry-After`; (b) uji `parseRetryAfterMs()` (delta detik & HTTP-date); (c) uji 50 klien simulasi boot bersamaan menyebar `≥ 15` dtk tanpa thundering herd; (d) uji penutupan soket lama sebelum membuat soket baru; (e) uji fallback polling tiap 30 dtk + coba ulang WS tiap 5 menit (`WS_RECONNECT_LONG_INTERVAL_SECONDS = 300`); (f) uji penghormatan `Retry-After` pada `429` di `SyncEngine` & `ConnectionManager`.
    2. Tambahkan konstanta `BOOT_JITTER_MAX_SECONDS = 15` dan `POLLING_INTERVAL_SECONDS = 30` secara identik pada `packages/protocol/src/constants.ts` di `signage-node` dan `signage-server` (jaga paritas protokol).
    3. Perbarui `packages/player-core/src/connection.ts`, `sync.ts`, dan `player.ts` (ekspor `computeBackoffDelayMs`, `computeInitialBootJitterMs`, `parseRetryAfterMs`, tutup soket lama di `connectWs()`, jitter boot 0–15 dtk, backoff 1→60 dtk ±20%, hormati `Retry-After`, polling 30 dtk, coba WS tiap 5 menit).
    4. Jalankan `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di kedua repo + cek `diff` protokol kosong, tandai `[x]`, dan commit `N0-4`.

- [x] **N0-5 Berkas deploy Linux** (N-01; `deploy/linux/`)
  - Tulis `signage-node.service` (Lampiran A), `signage-kiosk.sh` (Lampiran B), `node.env.example`, `fallback.html` (logo + "Menunggu konten", tanpa dependensi jaringan), `install-autostart.sh` (pasang paket, buat user `signage`, direktori `/opt/signage`, `/var/lib/signage`, `/etc/signage/node.env`, aktifkan unit, autologin LightDM/GDM/labwc, matikan blanking, pasang `chrony`/`fake-hwclock`, opsi `--data-partition`, `--overlay` terpisah dan **terakhir**; idempoten; `--dry-run`).
  - Selesai bila: `shellcheck` bersih; `systemd-analyze verify` tanpa galat; uji T-01..T-04 pada satu perangkat (SDD §10.11).
  - **Rencana singkat N0-5 (2026-12-08):**
    1. Tulis uji `test/deploy-linux.test.ts` lebih dulu (TDD Red): verifikasi keberadaan & izin berkas `deploy/linux/*`, validasi `signage-node.service` (tanpa `network-online.target`, hardening dasar, `ExecStart=/usr/bin/pnpm start:prod`, lulus `systemd-analyze verify`), validasi sintaks `bash -n` (& `shellcheck` bila tersedia) pada `signage-kiosk.sh` dan `install-autostart.sh`, uji eksekusi `install-autostart.sh --dry-run` (termasuk `--data-partition`, `--overlay` selalu terakhir, validasi `https://`, idempoten), serta `fallback.html` bebas dependensi jaringan dan `node.env.example` sesuai Lampiran C.
    2. Buat `deploy/linux/signage-node.service`, `deploy/linux/signage-kiosk.sh`, `deploy/linux/signage-kiosk.desktop`, `deploy/linux/node.env.example`, `deploy/linux/fallback.html`, dan `deploy/linux/install-autostart.sh` (`chmod +x` untuk skrip).
    3. Jalankan `systemd-analyze verify`, `bash -n`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `[x]`, dan commit `N0-5`. *(Catatan: uji fisik T-01..T-04 pada perangkat target dicatat sebagai prasyarat lapangan di `OPEN_QUESTIONS.md` / `reports/fase0.md`.)*

- [x] **N0-6 Build produksi & peluncuran** (N-01; `package.json`, `apps/web/vite.config.ts`)
  - Skrip `build:web` dan `start:prod` yang melayani `dist` pada `127.0.0.1:5174` (sementara memakai `vite preview --host 127.0.0.1`; digantikan host di N1-1). Proksi `/api` dan `/ws` membaca `SERVER_URL` dari lingkungan, bukan `localhost:3000` yang di-hardcode.
  - Selesai bila: `ss -ltnp` hanya menampilkan 127.0.0.1; unit `ExecStart` memakai `start:prod`; layar tayang setelah `systemctl reboot`.
  - **Rencana singkat N0-6 (2026-12-08):**
    1. Tulis uji `test/prod-build.test.ts` lebih dulu (TDD Red): (a) verifikasi skrip `build:web` dan `start:prod` di `package.json` serta `ExecStart=/usr/bin/pnpm start:prod` di `deploy/linux/signage-node.service`; (b) uji unit `resolveProxyTargets()` & factory `vite.config.ts` membaca `SERVER_URL` dari env (HTTPS→WSS, HTTP→WS, strip trailing slash, tanpa hardcode `localhost:3000`); (c) uji live proses `vite preview --host 127.0.0.1 --port <port>` dengan `SERVER_URL` menunjuk ke `server-sim` nyata, memverifikasi `GET /` (200), proksi `/api/v1/player/register` & `/healthz`, serta cek `ss -ltn` hanya mengikat `127.0.0.1`.
    2. Tambahkan skrip `build:web` pada `signage-node/package.json` dan perbarui `apps/web/vite.config.ts` dengan `resolveProxyTargets(env)` yang membaca `SERVER_URL` untuk proksi `/api`, `/ws`, dan `/healthz` pada `server` maupun `preview` (tetap ketat pada `127.0.0.1:5174`).
    3. Jalankan `pnpm build:web`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `[x]`, dan commit `N0-6`.

- [x] **N0-7 Autoplay & Chromium** (`signage-kiosk.sh`, `main.ts`)
  - Flag: `--kiosk --noerrdialogs --disable-infobars --no-first-run --disable-session-crashed-bubble --autoplay-policy=no-user-gesture-required --check-for-update-interval=31536000 --password-store=basic --user-data-dir=/var/lib/signage/chromium-profile`; pembersih `Singleton*` dan `exit_type` tiap iterasi gelung; tunggu `GET /` lokal ≤ 120 dtk. Pertahankan cadangan video bisu + lencana.
  - Selesai bila: video bersuara tayang otomatis setelah reboot tanpa interaksi pada profil A dan B; setelah `kill -9 chromium` kembali tayang ≤ 10 dtk; tidak muncul dialog "Restore pages".
  - **Rencana singkat N0-7 (2026-12-08):**
    1. Tulis uji `test/kiosk-autoplay.test.ts` lebih dulu (TDD Red): (a) uji unit helper `attemptVideoAutoplay()` untuk autoplay bersuara berhasil (badge tersembunyi), fallback video bisu + tampilkan `#audio-unmute-badge` saat `NotAllowedError`, dan pengabaian `AbortError`; (b) uji eksekusi runtime nyata `deploy/linux/signage-kiosk.sh` terhadap server HTTP lokal & mock Chromium: memverifikasi seluruh flag wajib, pembersihan `Singleton*` & `Preferences` (termasuk JSON berspasi) pada iterasi ke-1, pengiriman `kill -9` ke proses browser lalu relaunch otomatis `≤ 10` detik dengan pembersihan ulang pada iterasi ke-2, serta keluar bersih pada `SIGTERM`.
    2. Ekstrak helper `attemptVideoAutoplay()` di `apps/web/src/autoplay.ts` dan pakai di `apps/web/src/main.ts`; perkuat `deploy/linux/signage-kiosk.sh` agar mendukung `SIGNAGE_BROWSER_BIN` untuk harness uji serta regex `sed -E` toleran spasi pada `exited_cleanly`/`exit_type`.
    3. Jalankan `pnpm build:web`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `[x]`, dan commit `N0-7`.

- [x] **N0-8 Cadangan tampilan & lewati item rusak** (N-08/AN-20; `renderer.ts`, `scheduler.ts`)
  - Item gagal (error elemen media, gagal muat) dilewati ≤ 2 dtk, `error_count++`, event `render_error`; bila playlist kosong/semua gagal → `fallback.html` (iframe lokal atau route `/fallback`).
  - Selesai bila: uji dengan aset rusak dan playlist kosong: layar tidak pernah kosong; `error_count` tercermin di heartbeat.
  - **Rencana singkat N0-8 (2026-12-08):**
    1. Tulis uji `packages/player-core/test/fallback-render.test.ts` lebih dulu (TDD Red): verifikasi (a) playlist kosong / semua item gagal merender iframe `/fallback.html` (tidak pernah layar kosong) & `apps/web/public/fallback.html` identik dengan `deploy/linux/fallback.html`; (b) item aset hilang/rusak atau elemen media `<video>`/`<img>` yang memancarkan `error` atau gagal muat melebihi batas `≤ 2000ms` (`attachMediaFailureGuard`) segera dilewati ke item sehat berikutnya, mencatat event `render_error`, dan menaikkan `error_count` yang tercermin di payload heartbeat; (c) manifest baru me-reset status item gagal.
    2. Tambahkan `apps/web/public/fallback.html` dan rewrite `/fallback` → `/fallback.html` di `apps/web/vite.config.ts`; tambahkan penghitung `error_count` nyata di `TelemetryManager`; tambahkan pelacakan & lompatan item rusak (`reportItemFailure`) di `Scheduler`; tambahkan `renderFallback()`, callback `onRenderError`, dan `attachMediaFailureGuard()` (batas ≤ 2 dtk) di `Renderer`; hubungkan `PlayerCore.reportRenderError()` dan `apps/web/src/main.ts` (dengan penjaga `renderSeq` anti-race & pembersihan listener).
    3. Jalankan `pnpm build:web`, `lint`, `typecheck`, `test`, `test:contract`, `test:security` di `signage-node`, tandai `[x]`, dan commit `N0-8`.

- [x] **N0-9 Uji injeksi galat** (`tools/fault/`, skrip `pnpm test:fault`)
  - Skenario: T-18 (jam +1 jam), T-20 (server DB kosong), T-21 (`kill -9` berulang), T-22 (reconnect cepat), T-25 (manifest dimodifikasi; menunggu N1-5). Dijalankan terhadap `server-sim` dan, bila tersedia, server nyata.
  - Selesai bila: `pnpm test:fault` hijau; laporan di `reports/fase0.md` memakai templat `TESTING.md`.
  - **Rencana singkat N0-9 (2026-12-08):**
    1. Daftarkan skrip `"test:fault": "vitest run tools/fault/fault.test.ts"` di `signage-node/package.json` dan tulis suite `tools/fault/fault.test.ts` lebih dulu (TDD Red): mencakup **T-18** (jam node `+1 jam` terhadap `server-sim --fault clock_skew` dan `signage-server` nyata), **T-20** (server DB kosong / `device_not_found` mempertahankan cache + identitas utuh & mendukung pair ulang manual), **T-21** (`kill -9` berulang 3× berturut-turut terhadap proses browser di bawah `deploy/linux/signage-kiosk.sh` dengan relaunch `≤ 10 dtk`), **T-22** (reconnect WS cepat `< 25 dtk` saat server & `server-sim` masih mencatat soket lama → `4000 replaced` dan pengiriman `manifest.changed`/perintah ke soket baru), **T-23** (50 klien menyala bersamaan tersebar lewat boot jitter `0–15 dtk`), dan **T-25** (manifest dimodifikasi 1 bit / tanda tangan salah ditolak, mencatat `manifest_reject`, manifest lama tetap tayang).
    2. Lengkapi `tools/server-sim/src/index.ts` agar mendukung pelacakan soket aktif per perangkat (`4000 replaced`, `broadcastManifestChanged`, `getActiveSocket`) untuk T-22 dan mode modifikasi 1-bit payload manifest (`setTamperManifest`) untuk T-25.
    3. Jalankan `pnpm test:fault` hingga hijau, catat metrik & hasil aktual ke `signage-node/reports/fase0.md` memakai templat `TESTING.md`, jalankan verifikasi penuh (`build:web`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault`), tandai `[x]`, dan commit `N0-9`.

**Gerbang Fase 0:** kriteria K-1..K-4 lulus pada 1 node percontohan (profil A atau B).

## Fase 1 — node-host: identitas dan aset di sistem berkas, verifikasi nyata

- [x] **N1-1 Kerangka `apps/host`** (DEC-004/005/007)
  - Paket baru `apps/host` (TS, Node 22, ESM). Pasang `listen('127.0.0.1', 5174)` saja. Sajikan `apps/web/dist`. Endpoint `/__health`, `/__state/identity` (GET/PUT atomik + `.bak`), `/__state/kv`, `/__state/pubkey`, `POST /__sign` (ECDSA P-256 IEEE P1363, kunci dibuat saat pertama dipakai, `0600`). Tolak permintaan dengan `Host`/`Origin` selain loopback. `Type=notify` (`sd_notify READY=1`).
  - `adapters/host.ts`: `HostKeyStoreAdapter`, `HostStorageAdapter` (bagian state), `HostDeviceInfoAdapter`. `main.ts` memilih adaptor dari `window.__SIGNAGE_SHELL__ === 'host'` (deteksi `GET /__health`).
  - Migrasi: bila `localStorage` berisi identitas lama dan host kosong → unggah ke host sekali, lalu hapus dari `localStorage`.
  - Selesai bila: identitas bertahan setelah profil Chromium dihapus (T-26); `ss -ltnp` hanya loopback (T-27); tidak ada kunci privat di `localStorage`.
  - **Rencana singkat N1-1 (2026-12-08):**
    1. Tulis uji `apps/host/test/host.test.ts` lebih dulu (TDD Red): (a) T-26 persistensi identitas & kunci ECDSA P-256 (`0700`/`0600`, `.bak` recovery) melewati restart host dan reset `localStorage` (simulasi hapus profil Chromium), plus verifikasi tanda tangan IEEE P1363 dari `POST /__sign`; (b) T-27 pengikatan ketat `127.0.0.1` (tolak `0.0.0.0`/IP non-loopback); (c) ND-10/SEC-T36/SEC-T37 penolakan `Host` asing (DNS rebinding), `Origin` asing, `Sec-Fetch-Site: cross-site`, token `X-Signage-Host` hilang/salah, dan nol header CORS; (d) penyajian `apps/web/dist` (`/`, `/fallback`) dengan injeksi `<meta name="signage-shell">` & `<meta name="signage-host-token">`; (e) `sd_notify('READY=1')`; (f) adaptor `HostKeyStoreAdapter`/`HostStorageAdapter`/`HostDeviceInfoAdapter` & migrasi satu kali `localStorage` → host yang menghapus `player_config` dan `device_key_pair_jwk` dari `localStorage` (SEC-T33).
    2. Buat paket baru `apps/host` (`package.json`, `tsconfig.json`, `src/security.ts`, `src/storage.ts`, `src/sd-notify.ts`, `src/server.ts`, `src/index.ts`), daftarkan di `signage-node/package.json` & `scripts/lint.mjs`, dan perbarui `deploy/linux/signage-node.service` ke `Type=notify` + `apps/host/dist/index.js`.
    3. Buat `apps/web/src/adapters/host.ts` dan perbarui `apps/web/src/main.ts` agar otomatis mendeteksi host shell (`<meta name="signage-shell">` / `window.__SIGNAGE_SHELL__` / `GET /__health`), memilih adaptor host, dan menjalankan migrasi satu kali dari `localStorage`.
    4. Jalankan `pnpm install` (workspace link `@signage/host`), `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-1`.

- [x] **N1-2 Penyimpanan media di host** (N-04; `apps/host/src/media.ts`)
  - `PUT /__media/<sha>.part?offset=N` (menolak offset tidak berurutan), `POST /__media/<sha>/commit {size, sha256}` (host menghitung SHA-256 saat commit, `fsync`, `rename` ke `media/<sha>`, `fsync` direktori), `GET /__media/<sha>` dengan `Range`, `GET /__media` (daftar), `DELETE /__media/<sha>`, `GET /__media/<sha>/offset`. Hanya berkas yang lolos commit yang dapat disajikan.
  - Selesai bila: uji unit/integrasi (resume, hash salah ditolak, Range 206/416); aset 93 MB tersaji dan dapat di-seek.
  - **Rencana singkat N1-2 (2026-12-08):**
    1. Tulis uji `apps/host/test/media.test.ts` lebih dulu (TDD Red): (a) validasi ketat `<sha256>` 64-hex (tolak path traversal/non-hex); (b) unggah bertahap `.part` dengan resume (`GET /__media/<sha>/offset`), penolakan offset tidak berurutan (`409`), tidak tersaji sebelum commit (`404`), commit valid (`fsync` + `rename`), `GET /__media`, dan `DELETE /__media/<sha>`; (c) penolakan commit hash salah (`422 hash_mismatch`) & size salah (`400 size_mismatch`); (d) tabel uji `Range` (`200`, `206`, `416`, `Accept-Ranges: bytes`, `ETag`); (e) uji aset nyata **93 MiB** diunggah dalam potongan 8 MiB, di-commit dengan SHA-256 nyata, dan di-seek via `Range` (awal, tengah, akhir) dengan verifikasi byte eksak; (f) uji integrasi `HostStorageAdapter` menggunakan endpoint `/__media/*`.
    2. Buat `apps/host/src/media.ts` (`HostMediaStore` + `parseByteRange` RFC 9110) dengan streaming write/hash/read (tanpa buffering penuh di memori), `fsync` file & direktori, serta aturan ND-10 (token `X-Signage-Host` wajib untuk seluruh mutasi/daftar/offset; `GET /__media/<sha>` tetap dilindungi `Host`/`Origin`/`Sec-Fetch-Site` agar `<video>`/`<img>` bisa melakukan Range seek).
    3. Integrasikan rute `/__media/*` ke `apps/host/src/server.ts` dan perbarui `HostStorageAdapter` di `apps/web/src/adapters/host.ts` agar memakai `/__media/*` (termasuk helper resumable untuk `N1-3`).
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-2`.

- [x] **N1-3 Unduhan resumable** (N-05; `sync.ts`)
  - `downloadAsset`: potongan `Range` 8 MiB → `PUT` ke host; lanjut dari `offset` host; paralel = `policy.download_parallel`; retry per potongan dengan backoff; tidak ada `arrayBuffer()` seluruh berkas. GC hanya setelah aktivasi penuh + 24 jam.
  - Selesai bila: T-24 lulus (putus 60% + daya mati → lanjut); puncak memori renderer < 100 MB saat mengunduh 93 MB.
  - **Rencana singkat N1-3 (2026-12-08):**
    1. Tulis uji `packages/player-core/test/resumable-download.test.ts` lebih dulu (TDD Red): (a) T-24 unduh aset nyata ke `HostStorageAdapter`/`apps/host`, putus jaringan di ~60% + restart penuh host & `SyncEngine` (simulasi mati daya), lalu lanjut tepat dari offset host (`Range: bytes=<offset>-...`) tanpa mengunduh ulang 60% awal hingga commit SHA-256 sukses; (b) retry per potongan dengan backoff saat terjadi 503/galat jaringan sementara; (c) verifikasi batas paralelisme `policy.download_parallel`; (d) unduhan aset nyata **93 MiB** dalam potongan 8 MiB dengan puncak kenaikan memori heap < 100 MB; (e) GC hanya menghapus aset tak tereferensi setelah aktivasi penuh + masa tenggang 24 jam (tidak dihapus sebelum 24 jam).
    2. Tambahkan metode opsional resumable (`getPartialAssetOffset?`, `appendAssetChunk?`, `commitAsset?`) pada `StorageAdapter` di `packages/player-core/src/adapters.ts`.
    3. Perbarui `packages/player-core/src/sync.ts`: implementasikan `downloadAsset` berbasis potongan `Range` 8 MiB (`DOWNLOAD_CHUNK_SIZE_BYTES`) → `appendAssetChunk` → `commitAsset` dengan resume dari `getPartialAssetOffset`, retry per potongan + backoff eksponensial, batas konkurensi `policy.download_parallel`, serta GC masa tenggang 24 jam (`asset_gc_unreferenced`) hanya setelah aktivasi manifest berhasil.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-3`.

- [x] **N1-4 Aktivasi atomik & urutan rollback** (`sync.ts`)
  - Simpan `manifests/active.json` dan `active.prev.json` atomik; aktivasi hanya bila semua aset terverifikasi; satu aset gagal 3× → item dilewati + `asset_fail`, manifest tetap aktif bila lainnya lengkap (kebijakan: item kritis menahan aktivasi).
  - Selesai bila: uji putus daya saat aktivasi → boot berikutnya memakai manifest valid terakhir.
  - **Rencana singkat N1-4 (2026-12-08):**
    1. Tulis uji `packages/player-core/test/atomic-activation.test.ts` lebih dulu (TDD Red): (a) verifikasi penyimpanan atomik `manifests/active.json` dan `manifests/active.prev.json` (`0600`) di `apps/host` ketika berpindah v1 → v2; (b) simulasi putus daya saat aktivasi (`active.json` & `.bak` korup, atau tanda tangan `active.json` rusak) → boot berikutnya (`SyncEngine.init()`) otomatis rollback ke `manifests/active.prev.json` (v1 valid terakhir) dan `rollbackToPreviousManifest()` berfungsi; (c) satu aset non-kritis gagal 3× → mencatat `asset_fail` & `entry_skipped`, item tersebut dilewati dari playlist aktif, dan manifest tetap diaktifkan bila item lain lengkap; (d) item kritis (`meta.critical === true` atau item tunggal root) gagal 3× → aktivasi ditahan dan manifest valid sebelumnya tetap aktif.
    2. Tambahkan dukungan penyimpanan atomik `manifests/active.json` & `manifests/active.prev.json` (beserta endpoint `/__state/manifests/active`, `/__state/manifests/prev`, `/__state/manifests/rollback`) pada `apps/host/src/storage.ts` & `server.ts`, dan petakan `'active_manifest'` & `'active_manifest_prev'` di `HostStorageAdapter` (`apps/web/src/adapters/host.ts`).
    3. Perbarui `packages/player-core/src/sync.ts`: implementasikan retry 3× per aset, kebijakan skip item non-kritis (`entry_skipped`) vs tahan aktivasi untuk item kritis, penulisan `active_manifest_prev` + `active_manifest`, pemulihan rollback otomatis pada `init()`, `rollbackToPreviousManifest()`, serta proteksi aset `prevManifest` pada GC 24 jam.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-4`.

- [x] **N1-5 Verifikasi tanda tangan nyata** (N-03; `signer.ts`)
  - Hapus `return true`. Verifikasi ES256 di semua mode (WebCrypto; `@noble/curves` di konteks non-aman), kanonikalisasi RFC 8785. Pin `server_signing_keys` dari pairing ke penyimpanan; `manifest.keys` hanya menambah kunci jika `kid` baru ditandatangani kunci tepercaya.
  - Selesai bila: T-25 lulus (satu bit diubah ditolak, `manifest_reject`, manifest lama tetap tayang); fixture kontrak valid/invalid lulus di Node dan browser.
  - **Rencana singkat N1-5 (2026-12-08):**
    1. Tulis uji `packages/player-core/test/signature-verification.test.ts` lebih dulu (TDD Red): (a) cek statis `signer.ts` bebas dari fallback `return true` (NF-02) dan `connection.ts` tidak menerima `p.key` secara buta; (b) uji `verifyEs256JwkSync` (`@noble/curves` P-256 `{ lowS: false }`) & `verifyEs256JwkAsync` (WebCrypto + fallback non-secure) pada 20 tanda tangan ES256 OpenSSL + 1-bit flip; (c) uji `SignerManager` tanpa `node:crypto` (simulasi browser/non-secure) tetap menolak 1-bit tamper; (d) uji key pinning & rotasi kunci SC-19 (tolak self-signed `manifest.keys` palsu, terima penambahan `kid` baru hanya jika ditandatangani kunci ter-pin dan persist ke storage); (e) uji SEC-T34 (command audiens salah, kedaluwarsa, replay `command_id` persisten, dan manifest rollback `serial` lama); (f) uji T-25 end-to-end dengan `SyncEngine`.
    2. Tambahkan `"@noble/curves": "^2.4.0"` ke `packages/player-core/package.json` (`pnpm install --offline`), perbarui `packages/player-core/src/signer.ts` (hapus `return true`, implementasikan verifikasi ES256 nyata berbasis `@noble/curves` + WebCrypto + RFC 8785, pinning `pinned_server_signing_keys`, rotasi kunci tepercaya, anti-replay `command_id`/audiens/kedaluwarsa, dan pemeriksaan `serial`), tutup kepercayaan-diri `p.key` di `connection.ts`, dan hubungkan `loadPinnedKeys`/`pinServerSigningKeys` di `player.ts` & `apps/web/src/main.ts`.
    3. Tambahkan pula kasus SEC-T34 pada `test/security.test.ts`.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-5`.

- [x] **N1-6 Watchdog & pemulihan bertingkat** (N-09; `apps/host`, `renderer.ts`, unit)
  - Halaman mengirim `POST /__alive` tiap 10 dtk; host mengirim `sd_notify WATCHDOG=1` hanya bila denyut ≤ 60 dtk (unit `WatchdogSec=60`); `run/running.lock` + deteksi `unclean_shutdown` → verifikasi integritas aset bertahap di latar; skrip kiosk: 3× peramban gagal beruntun → `systemctl restart signage-node`; 5× → `systemctl reboot` (maks 1 reboot per 10 menit).
  - Selesai bila: membekukan halaman (`SIGSTOP` Chromium) → pulih otomatis ≤ 90 dtk; tidak ada loop reboot.
  - **Rencana singkat N1-6 (2026-12-08):**
    1. Tulis uji `apps/host/test/watchdog.test.ts` lebih dulu (TDD Red): (a) `POST /__alive` (dilindungi ND-10 `X-Signage-Host`) & `HostWatchdog`: mengirim `sd_notify('WATCHDOG=1')` hanya bila denyut ≤ 60 dtk, berhenti mengirim saat renderer membeku > 60 dtk (simulasi `SIGSTOP`), dan `startHostAliveHeartbeat()` dari `apps/web/src/adapters/host.ts` mengirim denyut berkala; (b) `run/running.lock` dibuat saat start (`0600`) & dihapus saat shutdown bersih; bila tertinggal (`unclean_shutdown: true`), host memverifikasi integritas aset media bertahap di latar dan menghapus berkas korup sambil mempertahankan berkas valid; (c) unit `deploy/linux/signage-node.service` mengaktifkan `WatchdogSec=60` dan lulus `systemd-analyze verify`; (d) uji eskalasi nyata `deploy/linux/signage-kiosk.sh` (3× crash → `systemctl restart signage-node`, 5× crash → `systemctl reboot` sekali, 5× crash berikutnya dalam < 10 menit → ditahan oleh `REBOOT_GUARD_SECONDS=600`, tanpa loop reboot).
    2. Buat `apps/host/src/watchdog.ts` (`HostWatchdog` + `run/running.lock` + verifikasi integritas media bertahap di latar), tambahkan `POST /__alive`, laporan watchdog di `GET /__health`, & loop timer `WATCHDOG=1` (20 dtk) di `apps/host/src/server.ts` & `index.ts`.
    3. Tambahkan `startHostAliveHeartbeat()` (10 dtk) pada `apps/web/src/adapters/host.ts`, panggil di `apps/web/src/main.ts` saat mode host, aktifkan `WatchdogSec=60` di `deploy/linux/signage-node.service`, dan dukung `SIGNAGE_RELAUNCH_SLEEP` (default `2`) di `deploy/linux/signage-kiosk.sh`.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-6`.

- [x] **N1-7 Telemetri nyata & antrean event persisten** (N-09; `telemetry.ts`, `apps/host/src/sysinfo.ts`)
  - `/__sysinfo`: `statfs`, CPU, memori, suhu (`/sys/class/thermal`), uptime. `error_count` nyata. Screenshot nyata (`POST /__screenshot` → host menangkap lewat `grim`/`import`/CDP) menggantikan kanvas palsu. Antrean event JSONL di `events/queue.jsonl` (maks 1000, FIFO, idempoten), dikirim ulang setelah koneksi pulih.
  - Selesai bila: nilai nyata tampil di CMS; antrean bertahan setelah `kill -9` dan terkirim tanpa duplikat.
  - **Rencana singkat N1-7 (2026-12-08):**
    1. Tulis uji `apps/host/test/telemetry-host.test.ts` lebih dulu (TDD Red): (a) `GET /__sysinfo` & `HostDeviceInfoAdapter` membaca `statfs` (`free_bytes > 0`), `cpu`, `mem`, `uptime_s`, dan suhu `temp_c` dari `/sys/class/thermal`; (b) `POST /__screenshot` mengembalikan tangkapan layar nyata (≤ 2 MiB) & cek statis `apps/web/src/main.ts` bebas dari kanvas palsu `'Digital Signage Screen Snapshot'` (NF-07); (c) `events/queue.jsonl` (`0600`) menerapkan batas FIFO 1000, idempotensi `id`, tahan simulasi `kill -9` (restart host + baris terpotong), dan setelah koneksi pulih mengirim ulang event & telemetri nyata (`free_bytes`, `temp_c`, `error_count`) ke `signage-server` nyata sehingga tampil pada `GET /api/v1/screens/:id` (`diagnostics` CMS S1-8) tanpa duplikat.
    2. Buat `apps/host/src/sysinfo.ts` (`readSystemInfo` + `captureHostScreenshot` via `grim`/`scrot`/`import`) dan `apps/host/src/event-queue.ts` (`HostEventQueue` di `events/queue.jsonl`), lalu daftarkan rute `/__sysinfo`, `POST /__screenshot`, `GET/POST /__events`, `POST /__events/ack` pada `apps/host/src/server.ts`.
    3. Perluas `StorageAdapter`/`DeviceInfoAdapter` di `packages/player-core/src/adapters.ts`, hubungkan antrean JSONL host + `temp_c` + `uptime_s` + `error_count` nyata di `packages/player-core/src/telemetry.ts`, perbarui `HostStorageAdapter`/`HostDeviceInfoAdapter` di `apps/web/src/adapters/host.ts`, dan ganti kanvas palsu di `apps/web/src/main.ts` dengan `POST /__screenshot`.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-7`.

- [x] **N1-8 Provisioning & first boot** (AN-01/13/22)
  - Baca `/boot/firmware/signage-node.json` (atau partisi data) berisi `server_urls[]`, `ca_fingerprint`, `enrollment_token?`, `node_name_prefix`; mDNS `_signage._tcp`; layar pairing otomatis (kode+QR) pada boot pertama; mulai tayang segera setelah aset item pertama lengkap; "Menunggu server" dengan alamat yang dicoba bila server tak terjangkau.
  - Selesai bila: node baru tanpa input keyboard muncul kode pairing, dipasangkan dari CMS, dan tayang; boot berikutnya langsung tayang.
  - **Rencana singkat N1-8 (2026-12-08):**
    1. Tulis uji `apps/host/test/provisioning.test.ts` lebih dulu (TDD Red): (a) pembacaan urutan `/boot/firmware/signage-node.json` → `<stateDir>/signage-node.json` → env + validasi ketat HTTPS/CA fingerprint (ND-04) + parser & discovery mDNS `_signage._tcp` (`avahi-browse -ptr`) + endpoint `GET /__provisioning` (ND-10); (b) alur first boot zero-keyboard (`runFirstBootProvisioning` & QR SVG): semua URL tak terjangkau → status `waiting_server` menampilkan daftar alamat dicoba; fallback ke URL server nyata → auto-register menghasilkan kode pairing + QR SVG → dipasangkan dari CMS → tersimpan di `identity.json` → boot berikutnya langsung tayang tanpa setup; (c) `SyncEngine` first boot mengaktifkan penayangan segera setelah aset item pertama lengkap sembari menyelesaikan aset berikutnya di latar.
    2. Buat `apps/host/src/provisioning.ts` (pembaca berkas boot/partisi data/env + `parseAvahiBrowseOutput` / `discoverMdnsServers`) dan ekspos `GET /__provisioning` di `apps/host/src/server.ts`.
    3. Buat `packages/player-core/src/provisioning.ts` (`runFirstBootProvisioning`, `buildPairingQrPayload`, `renderPairingQrSvg`), perbarui `packages/player-core/src/sync.ts` untuk aktivasi dini item pertama pada first boot (`activeManifest === null`), ekspor dari `packages/player-core/src/index.ts`, tambahkan `fetchHostProvisioning` di `apps/web/src/adapters/host.ts`, dan hubungkan layar otomatis "Menunggu server" + pairing (kode+QR) + auto-playback di `apps/web/src/main.ts`.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-8`.

- [x] **N1-9 Profil root read-only (profil A)** (SDD §10.12)
  - `install-autostart.sh --data-partition` + `--overlay` (terakhir); verifikasi bahwa seluruh penulisan ada di `/var/lib/signage`; mode pemeliharaan (`signage-maintenance on|off`).
  - Selesai bila: T-16 lulus (cabut daya 10× saat unduh/aktivasi; tidak ada korupsi; identitas utuh).
  - **Rencana singkat N1-9 (2026-12-08):**
    1. Tulis uji `test/readonly-profile.test.ts` lebih dulu (TDD Red): (a) verifikasi skrip `deploy/linux/signage-maintenance` (`on|off|status`, executable, `bash -n`, auto-off 60 menit ND-02, toggle SSH & state); (b) verifikasi `install-autostart.sh --dry-run --data-partition ... --overlay` memasang `signage-maintenance`, memverifikasi semua jalur tulis di `/var/lib/signage`, dan menempatkan `--overlay` di langkah paling akhir; (c) verifikasi runtime `apps/host` berjalan bersih dengan `webDistDir` berizin read-only (`0555`) dan seluruh penulisan terkungkung di `stateDir`; (d) uji **T-16** simulasi 10× putus daya mendadak saat unduh & aktivasi manifest — tidak ada korupsi, identitas & kunci privat utuh, rollback & resume berjalan bersih.
    2. Buat `deploy/linux/signage-maintenance` (`chmod +x`) dengan subperintah `on`, `off`, `status`, dan timer auto-off 60 menit (`systemd-run` / fallback).
    3. Perbarui `deploy/linux/install-autostart.sh` untuk memasang `signage-maintenance`, menambahkan langkah verifikasi seluruh jalur tulis di `/var/lib/signage`, serta menjaga `--overlay` sebagai langkah terakhir sesudah `--data-partition`.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-9`.

- [x] **N1-10 Gateway jaringan & TLS pinning** (N1-10, DEC-004/AGENTS #5; `apps/host/src/net.ts`)
  - `Net` adaptor via host: `/__net/*` (REST proksi bertanda tangan oleh host, WS lewat host) dengan verifikator rantai yang hanya menerima CA ber-SHA-256 = `ca_fingerprint`. Halaman tidak lagi memanggil server langsung (CSP `connect-src 'self'`).
  - Selesai bila: koneksi ke server dengan CA berbeda ditolak; uji penerimaan tetap hijau; kunci tidak pernah keluar dari host. *(Dapat digeser ke akhir Fase 1; catat penyimpangan AGENTS #5 di DECISIONS sampai selesai.)*
  - **Rencana singkat N1-10 (2026-12-08):**
    1. Tambahkan `ws` (`^8.23.0`) & `@types/ws` (`^8.18.2`) ke `apps/host/package.json` secara offline (`pnpm install --offline`).
    2. Tulis uji `apps/host/test/net-gateway.test.ts` & tambahkan `SEC-T35` ke `test/security.test.ts` lebih dulu (TDD Red): (a) buat 2 Root CA nyata (`CA-A`, `CA-B`) + sertifikat server TLS ber-SAN `IP:127.0.0.1, DNS:localhost` serta sertifikat SAN salah; (b) verifikasi `POST /__net/fetch` & `HostNetAdapter.fetch()` menerima server `CA-A` bila dipin ke `SHA256(CA-A)` dan MENOLAK server `CA-B` (CA berbeda) serta server ber-SAN salah (SEC-T35); (c) verifikasi `GET /__net/ws` (WebSocket upgrade) & `HostNetAdapter.createWebSocket()` meneruskan pesan + subprotocol `signage.v1` ke `WSS CA-A` dan MENOLAK `WSS CA-B`; (d) verifikasi `GET /` menyertakan header `Content-Security-Policy` dengan `connect-src 'self'` dan kunci privat tetap eksklusif di host.
    3. Buat `apps/host/src/net.ts` (`verifyPinnedTlsChain`, `createPinnedHttpsAgent`, `proxyHostFetch`, `attachHostWsProxy`), integrasikan `/__net/fetch`, `/__net/ws`, dan header CSP `connect-src 'self'` pada `apps/host/src/server.ts`, tambahkan `HostNetAdapter` di `apps/web/src/adapters/host.ts`, dan aktifkan `HostNetAdapter` di `apps/web/src/main.ts` pada mode host.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N1-10`.

**Gerbang Fase 1:** K-1..K-10 lulus pada profil A dan B; `reports/fase1-A.md`, `reports/fase1-B.md` terisi.

## Fase 2 — Fitur piSignage (setelah Fase 1 stabil)
- [x] **N2-1 Jadwal & masa berlaku** (AN-26): konsumsi `schedule`/`valid_from/valid_to` dari manifest via `packages/engine`; tergantung S2-1.
  - **Rencana singkat N2-1 (2026-12-08):**
    1. Tulis uji `packages/engine/test/schedule-validity.test.ts` lebih dulu (TDD Red): (a) verifikasi `isItemActive()` & `resolveManifestItems()` menegakkan `valid_from`/`valid_to` (sebelum `valid_from` tidak aktif, di dalam rentang aktif, sesudah `valid_to` tidak aktif, timestamp korup fail-closed `false`), baik berdiri sendiri maupun kombinasi AND bersama `schedule{rrule,start,end}` dalam timezone layar (`Asia/Jakarta`); (b) verifikasi normalisasi jam tengah malam (`00:xx`) di `isRRuleActive()`; (c) uji integrasi `Scheduler` (`packages/player-core`) mengonsumsi manifest bertanda tangan dari `S2-1` (`ManifestService`) sehingga otomatis beralih dari item promo terjadwal ke item reguler atau `null` (fallback) saat melewati `valid_to` / jendela `rrule`.
    2. Perbarui `packages/engine/src/resolver.ts` (`isItemActive` memeriksa `valid_from`/`valid_to` fail-closed sebelum dan bersama `schedule`) dan `packages/engine/src/rrule.ts` (normalisasi jam `24` → `0`).
    3. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N2-1`.
- [x] **N2-2 Update & rollback Linux** (AN-09): pemasangan atomik `releases/<ver>` + symlink `current`; rollback setelah 3 kegagalan start; event `update_rollback`; tergantung S2-2.
  - **Rencana singkat N2-2 (2026-12-08):**
    1. Tulis uji `apps/host/test/updater.test.ts` lebih dulu (TDD Red): (a) verifikasi penolakan tanda tangan Ed25519 palsu, SHA-256 tidak cocok, dan anti-downgrade semver; (b) verifikasi pemasangan atomik ke `releases/<ver>` + atomic symlink swap `current` (tanpa menghapus versi sebelumnya); (c) simulasi 3 kegagalan start berturut-turut (`recordBootAttempt()` 3×) → symlink `current` otomatis kembali ke `releases/<prev>` dan mencatat event `update_rollback` pada `HostEventQueue` (`events/queue.jsonl`); (d) verifikasi `markBootHealthy()` mengonfirmasi rilis baru tanpa rollback.
    2. Buat `apps/host/src/updater.ts` (`LinuxReleaseUpdater`, verifikasi Ed25519 + SHA-256 + anti-downgrade, atomic symlink swap `current`, pelacakan `update-state.json` `0600`, dan pencatatan `update_rollback` ke `HostEventQueue`) tanpa mengaktifkan auto-updater Tauri tak terverifikasi (menjaga `SN0-4` 100% hijau).
    3. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N2-2`.
- [x] **N2-3 Daya layar CEC** (AN-24): adaptor `DisplayPower` (`cec-ctl` / `cec-client`), `cmd.power` bertanda tangan, jadwal dari manifest (`policy.power`), "display hilang ≠ crash" (tunggu ≤ 60 dtk, maks 1 reboot); tergantung S2-3.
  - **Rencana singkat N2-3 (2026-12-08):**
    1. Tulis uji `apps/host/test/display-power-cec.test.ts` lebih dulu (TDD Red): (a) `LinuxCecDisplayPowerAdapter` memanggil `cec-ctl` (dan fallback `cec-client` bila `cec-ctl` tak ada) untuk `on`/`standby` dan membaca status `on`/`standby`/`absent`, plus rute host ND-10 `POST /__display/power` & `GET /__display/status`; (b) `evaluatePowerPolicy(policy.power, nowMs)` mendukung `days`, `tz` (`Asia/Jakarta`), dan jendela lintas tengah malam; (c) `CommandHandler` mengeksekusi `cmd.power` (`on`/`standby`); (d) `DisplayPowerController` menegakkan "display hilang ≠ crash" (tunggu ≤ 60 dtk tanpa reboot bila kembali, dan maks 1× recovery reboot bila hilang > 60 dtk, tanpa loop).
    2. Tambah antarmuka `DisplayPowerAdapter` di `packages/player-core/src/adapters.ts`, buat `packages/player-core/src/display-power.ts` (`evaluatePowerPolicy`, `DisplayPowerController`), tambahkan `cmd.power` (`onPower`) di `packages/player-core/src/command.ts`, ekspor dari `packages/player-core/src/index.ts`.
    3. Buat `apps/host/src/display-power.ts` (`LinuxCecDisplayPowerAdapter`) dan daftarkan rute `/__display/power` & `/__display/status` di `apps/host/src/server.ts`.
    4. Jalankan `build`, `build:sim`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, `test:fault` di `signage-node`, tandai `[x]`, dan commit `N2-3`.

---
## Lampiran A — `deploy/linux/signage-node.service`
```ini
[Unit]
Description=Signage Node - local host (identity, media, watchdog)
# Sengaja TANPA network-online.target
After=local-fs.target network.target
StartLimitIntervalSec=0

[Service]
Type=notify
NotifyAccess=main
User=signage
Group=signage
WorkingDirectory=/opt/signage/signage-node
Environment=NODE_ENV=production
EnvironmentFile=-/etc/signage/node.env
ExecStart=/usr/bin/node apps/host/dist/index.js
Restart=always
RestartSec=3
WatchdogSec=60
StateDirectory=signage
StateDirectoryMode=0700
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
ReadWritePaths=/var/lib/signage

[Install]
WantedBy=multi-user.target
```
Sebelum N1-1 selesai: `Type=simple`, tanpa `WatchdogSec`, `ExecStart=/usr/bin/pnpm start:prod`.

## Lampiran B — `deploy/linux/signage-kiosk.sh`
Salin dari SDD §10.6 dengan perubahan: URL `http://127.0.0.1:5174/`; tunggu `GET /__health` (fallback `GET /`); hitung kegagalan beruntun (3× → `sudo systemctl restart signage-node`, 5× → reboot terkendali dengan penjaga 10 menit); keluar dari gelung hanya via `SIGTERM`. Pemicu: `~/.config/autostart/signage-kiosk.desktop` (GNOME/XFCE/LightDM) atau `~/.config/labwc/autostart` (Raspberry Pi OS).

## Lampiran C — `node.env.example`
```
SERVER_URL=https://192.168.1.10
CA_FINGERPRINT=<sha256 root CA>
SIGNAGE_STATE_DIR=/var/lib/signage
SIGNAGE_PLAYER_URL=http://127.0.0.1:5174/
SIGNAGE_PROFILE_DIR=/var/lib/signage/chromium-profile
```
