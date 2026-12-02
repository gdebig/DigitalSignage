# SECURITY — signage-node (v1.0)

Spesifikasi keamanan sisi node (layar). Komunikasi: `SECURITY_PROTOCOL.md` (identik di kedua repo). Keamanan server: `signage-server/docs/SECURITY.md`. Dasar: audit kode 2026-12-01.

## 1. Model ancaman node
**Aset:** kunci perangkat + token (menentukan identitas layar), kebenaran konten yang tayang, kendali atas layar yang dilihat publik, integritas OS/aplikasi.
**Penyerang:** (B1) orang dengan akses fisik ke layar (keyboard USB, port, kabel); (B2) konten web/iframe berbahaya yang dimuat di layar; (B3) perangkat LAN yang menyerang port node; (B4) penyerang yang membajak jalur server (lihat protokol); (B5) pencuri node; (B6) rantai pasok/pembaruan palsu.
**Prinsip:** layar dianggap **tidak aman secara fisik**; kompromi satu node tidak boleh memberi akses ke node lain atau ke server di luar hak satu layar; kegagalan keamanan berujung tayangan netral/aman, bukan kendali penyerang.

## 2. Temuan audit keamanan node (terverifikasi dari kode)
| ID | Sev. | Temuan | Bukti | Perbaikan |
|---|---|---|---|---|
| **NF-01** | **Kritis** | **Setup dapat dibuka tanpa PIN**: `Ctrl+S` langsung menampilkan formulir setup; siapa pun dengan keyboard dapat mengganti alamat server dan mendaftarkan ulang layar ke server palsu. PIN hanya dibuat saat setup, tidak diminta untuk membuka setup. | `main.ts` ±baris 162–174 | ND-08 |
| **NF-02** | **Kritis** | **Verifikasi tanda tangan manifest/perintah dilewati di browser** (`return true`); `manifest.keys` dipercaya sendiri. Server palsu atau MITM dapat menayangkan konten dan menjalankan perintah. | `packages/player-core/src/signer.ts` | ND-05 |
| **NF-03** | Tinggi | **Skema bawaan `http://`**: alamat server tanpa skema otomatis menjadi `http://` (teks-biasa); tidak ada pin CA/SAN di jalur web. | `main.ts` ±baris 195 | ND-04, SC-02/03 |
| **NF-04** | Tinggi | **Kunci perangkat (JWK, `extractable`) dan token di `localStorage`**: terbaca oleh JS apa pun yang berjalan di origin halaman (XSS, iframe sama-origin) dan bertentangan dengan AGENTS #6. | `adapters/web.ts` | ND-06 (kunci di host) |
| **NF-05** | Tinggi | **Listener LAN**: `start:prod` = `vite preview --host` dan `vite.config.ts` `host: true` mengikat semua antarmuka (`0.0.0.0:5174`), menyajikan UI dan proksi `/api`,`/ws`; mode dev menambah HMR/source map. Bertentangan dengan "outbound-only". | `package.json`, `vite.config.ts` | ND-02 |
| **NF-06** | Sedang | **Peluncur Tauri**: tanpa relaunch, tanpa CSP terverifikasi, variabel lingkungan GPU spesifik mesin (belum diaudit mendalam). | `main.rs` | Ditunda (DEC-004); audit sebelum dipakai |
| **NF-07** | Sedang | **Telemetri/screenshot**: cadangan kanvas palsu; antrean event di `localStorage`. | `telemetry.ts`, `main.ts` | ND-18 |
| **NF-08** | Sedang | **Pembaruan**: server mengirim tanda tangan tiruan; node belum punya pengecekan nyata (jangan dihidupkan). | `updates/service.ts` | ND-17 |

## 3. Persyaratan

### 3.1 Sistem operasi dan akses fisik
- **ND-01 Akun & hak.** Pengguna `signage` (host) dan `signage-ui` (peramban), keduanya non-login (`/usr/sbin/nologin` untuk shell interaktif) tanpa `sudo`; root terkunci. `/opt/signage` milik `root`, hanya-baca bagi `signage`. Kiosk script memulai ulang layanan lewat aturan `polkit`/`sudoers` terbatas pada perintah `systemctl restart signage-node` dan `reboot` saja.
- **ND-02 Jaringan masuk.** `nftables`: kebijakan masuk **drop**; izinkan hanya `established,related`, loopback, DHCP, ICMP terbatas, dan **SSH 22/tcp dari subnet admin hanya dalam mode pemeliharaan** (SSH nonaktif secara bawaan, diaktifkan `signage-maintenance on`, mati otomatis 60 menit). `ss -ltnp` hanya menampilkan `127.0.0.1:5174` (+ mDNS bila dipakai). Vite preview/dev **dilarang** di perangkat produksi.
- **ND-03 Jaringan keluar.** Aturan per-UID: `signage` (host) → hanya `SERVER_IP:443` dan NTP ke server (`123/udp`) + DHCP/mDNS; `signage-ui` (Chromium) → **loopback saja** (profil `strict`, bawaan). Di unit host: `IPAddressDeny=any`, `IPAddressAllow=<SERVER_IP>/32 127.0.0.0/8`. Profil `web-enabled` (konten web/YouTube) membuka `80/443` untuk `signage-ui` ke domain pada allowlist kebijakan (diselesaikan ke IP melalui resolver internal) dan dicatat sebagai penurunan keamanan di `DECISIONS.md`.
- **ND-07 Akses fisik.** Matikan konsol serial, Bluetooth, dan Wi-Fi bila tidak dipakai; `usbguard` (atau aturan udev) hanya mengizinkan kelas **HID keyboard** dan menolak penyimpanan massal, jaringan USB, dan perangkat lain; port HDMI-CEC diperlukan, kabel USB-CEC didaftarkan sebagai perangkat yang diizinkan secara eksplisit; pindah VT dinonaktifkan (`DontVTSwitch`, atau tidak ada getty), `Ctrl+Alt+Del` dinonaktifkan (`systemctl mask ctrl-alt-del.target`); bootloader: urutan boot hanya penyimpanan internal (x86: kata sandi BIOS + Secure Boot bila ada; Pi: tanpa boot USB/jaringan). Layar/kabel/kotak dipasang pada enklosur terkunci (prosedur fisik, §6).
- **ND-09 Pembaruan OS.** Profil B: `unattended-upgrades` (keamanan saja) dalam jendela pemeliharaan; profil A (root read-only): pembaruan lewat mode pemeliharaan atau image baru; versi kernel/Chromium/Node dicatat di heartbeat (`capabilities`).

### 3.2 Aplikasi dan identitas
- **ND-04 Alamat dan transport server.** Skema **wajib** `https://`; skema yang hilang → ditolak (bukan di-`http://`). Verifikasi rantai ke `ca_fingerprint` **dan** SAN (SC-02) dilakukan `apps/host` (gateway jaringan, N1-10); halaman tidak memanggil server langsung (`connect-src 'self'`). `ca_fingerprint` wajib pada setup/provisioning; bila kosong setup ditolak.
- **ND-05 Verifikasi tanda tangan** manifest dan perintah di semua mode sesuai SC-07/SC-08: ES256 nyata, pin kunci dari pairing, `serial`, `screen_id`, audiens/kedaluwarsa/`command_id` (persisten), tanpa `return true`. Gagal → tolak, event `manifest_reject`/`cmd_rejected`, manifest aktif tetap.
- **ND-06 Kunci dan token.** Dibuat dan disimpan oleh host (`keys/device.key` `0600`, pemilik `signage`), **tidak pernah** dikirim ke halaman; tanda tangan lewat `POST /__sign`. Token perangkat hanya di host (`identity.json` `0600`); tidak ada rahasia di `localStorage`/IndexedDB/URL/log. Bila TPM 2.0 tersedia (profil B), kunci disegel ke TPM (opsional, F2).
- **ND-08 Setup & PIN.** Setelah node `PAIRED`, membuka setup/overlay, mengganti server, `cmd`-lokal, dan keluar dari kiosk **wajib PIN** (PBKDF2-SHA256 600k). Sebelum PIN benar: setup tidak tampil sama sekali (tidak sekadar tersembunyi). Penguncian: 5 salah → 5 menit, lalu 15, 60 menit; **penghitung dan waktu kunci dipersist** dan memakai `clock_anchor` sehingga mencabut daya tidak mengatur ulang. Setup pada node `PAIRED` yang mengganti server hanya lewat `cmd.migrate` bertanda tangan atau PIN + konfirmasi ganda. Layar pairing awal (belum `PAIRED`) menampilkan sidik jari kunci (SC-17) dan tidak menerima input alamat dari jaringan.

### 3.3 Halaman player dan host lokal
- **ND-10 Host API terlindungi** (`/__*`, loopback): (a) `Host` harus persis `127.0.0.1:5174`; (b) `Origin` (bila ada) harus `http://127.0.0.1:5174`, `Sec-Fetch-Site: same-origin`; (c) token per-boot acak 256 bit `X-Signage-Host` yang disuntikkan host ke halaman utama saat dimuat (bukan tersedia untuk iframe berbeda-origin/bersandbox); (d) tanpa CORS; (e) batas ukuran/laju; (f) tanpa endpoint yang menjalankan perintah shell atau membaca jalur sembarang (jalur media hanya lewat `<sha256>` heksadesimal 64). Ini melindungi dari konten iframe (B2) dan DNS rebinding.
- **ND-11 CSP & sandbox.** Halaman player: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; frame-src <allowlist kebijakan>; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`. Iframe konten web: `sandbox="allow-scripts"` (tanpa `allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-forms`), `referrerpolicy="no-referrer"`, `allow=""`; hanya domain di `policy.domain_allowlist`; paket HTML5 dari origin terpisah (port/`*.localhost` berbeda). Tanpa `eval`, tanpa `innerHTML` dari data server tanpa sanitasi (DOMPurify), setiap string dari manifest diperlakukan sebagai data.
- **ND-12 Profil konten web.** `strict` (bawaan): hanya gambar/video/HLS lokal dan HTML5 terpaket; konten web/YouTube **nonaktif**. `web-enabled`: diaktifkan per layar oleh Admin; egress `signage-ui` dibuka sesuai ND-03; dicatat audit. Konten web dalam iframe tanpa hak ke host (ND-10).

### 3.4 Peramban kiosk
- **ND-13 Kebijakan Chromium terkelola** (`/etc/chromium/policies/managed/signage.json`, dimiliki root): `URLBlocklist:["*"]`, `URLAllowlist:["http://127.0.0.1:5174/*", …allowlist profil]`, `DeveloperToolsAvailability:2`, `ExtensionInstallBlocklist:["*"]`, `PasswordManagerEnabled:false`, `AutofillAddressEnabled/AutofillCreditCardEnabled:false`, `PrintingEnabled:false`, `AllowFileSelectionDialogs:false`, `DefaultGeolocationSetting:2`, `DefaultNotificationsSetting:2`, `DefaultWebUsbGuardSetting:2`, `DefaultSerialGuardSetting:2`, `DefaultSensorsSetting:2`, `BrowserSignin:0`, `SyncDisabled:true`, `MetricsReportingEnabled:false`, `TranslateEnabled:false`, `IncognitoModeAvailability:1`, `SafeBrowsingEnabled:false` (tanpa egress), `URLBlocklist` untuk `chrome://*`, `view-source:*`, `file://*`, `javascript:`. **Dilarang** `--remote-debugging-port` (TCP); tangkapan layar lewat `grim`/`scrot`/`--remote-debugging-pipe`. Tanpa `--no-sandbox` (sandbox Chromium aktif; di Pi pastikan `user namespaces` tersedia). Flag: `--kiosk --noerrdialogs --disable-infobars --disable-pinch --overscroll-history-navigation=0 --disable-features=Translate,InfobarForExtensionInstall --autoplay-policy=no-user-gesture-required`.
- **ND-14 Pintasan keluar.** Uji bahwa `F11`, `Ctrl+L/T/N/W/Shift+N`, `Alt+F4`, `Ctrl+Alt+T`, klik kanan, `Ctrl+Shift+I`, `F12`, tarik-lepas berkas/URL, tombol media, dan `Ctrl+S` tidak memberi akses ke peramban/OS tanpa PIN; peramban diluncurkan ulang otomatis bila keluar (relaunch loop).

### 3.5 Layanan host (systemd)
- **ND-15 Sandbox unit.** `NoNewPrivileges=true`, `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `PrivateDevices=true` (kecuali `/dev/cec*` bila CEC: `DeviceAllow=/dev/cec0 rw`), `ProtectKernelTunables/Modules/ControlGroups=true`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, `RestrictNamespaces=true`, `LockPersonality=true`, `RestrictSUIDSGID=true`, `CapabilityBoundingSet=`, `SystemCallFilter=@system-service`, `SystemCallArchitectures=native`, `ReadWritePaths=/var/lib/signage`, `UMask=0077`, `IPAddressDeny/Allow` (ND-03). (Jangan memakai `MemoryDenyWriteExecute` — V8 memerlukan JIT.)
- **ND-16 Berkas.** `/var/lib/signage` `0700`; `identity.json`, kunci, token `0600`; log `0640`; tulis atomik; tidak ada rahasia di argumen proses atau lingkungan yang terlihat di `ps` (baca dari berkas).

### 3.6 Pembaruan
- **ND-17 Updater.** **Dinonaktifkan** sampai SV-18 selesai. Setelahnya: periksa tiap 6 jam (jitter); unduh artefak dan tanda tangan **minisign** dari server; verifikasi dengan **kunci rilis publik yang tertanam di paket terpasang** (bukan dari server); verifikasi `sha256`; tolak `version` ≤ terpasang kecuali `rollback` bertanda tangan; pasang ke `releases/<ver>` lalu ganti symlink atomik; uji start 3×, gagal → rollback + event `update_rollback`; pembaruan tidak berjalan saat jendela ON konten kritis kecuali dalam jendela pemeliharaan yang ditentukan.

### 3.7 Data, log, privasi
- **ND-18 Log & telemetri.** Tanpa token/kunci/PIN/URL bertoken; batas 50 MB berputar; screenshot hanya atas perintah bertanda tangan, tipe JPEG ≤ 2 MiB, dapat dimatikan per layar (`policy.screenshots=false`) untuk ruang sensitif; antrean event di host (JSONL) dengan batas 1000.
- **ND-19 Penghapusan aman.** `cmd.reset` (bertanda tangan, Admin) dan tindakan PIN menghapus identitas dan media (`shred` best-effort; pada flash tidak menjamin) dan mengembalikan ke Setup. Node yang dihapus dari CMS otomatis `device_revoked` pada kontak berikutnya (D-2).
- **ND-20 Waktu.** NTP ke server (autentikasi NTS bila tersedia); `clock_anchor` (SC-12); jam tidak pernah menjadi satu-satunya dasar keputusan keamanan selain batas toleransi tanda tangan.

## 4. Matriks kepatuhan (status kode 2026-12-01)
| ID | Status |
|---|---|
| ND-01..03, 07, 09 | ❌ belum ada berkas deploy/OS hardening |
| ND-04 | ❌ (skema bawaan `http://`) |
| ND-05 | ❌ (`return true`) |
| ND-06 | ❌ (`localStorage`) |
| ND-08 | ❌ (Ctrl+S tanpa PIN) |
| ND-10..11 | ❌ (tanpa host; CSP belum diverifikasi) |
| ND-12..14 | ❌ |
| ND-15..16 | ❌ (unit belum ada) |
| ND-17 | n/a (dinonaktifkan) |
| ND-18..20 | ◐ |

## 5. Uji keamanan node (`pnpm test:security`, `reports/`)
| ID | Uji | Lulus bila |
|---|---|---|
| SEC-T30 | Tekan `Ctrl+S` pada node `PAIRED` tanpa PIN | Tidak ada formulir/perubahan; hanya prompt PIN |
| SEC-T31 | PIN salah 5×, cabut daya, coba lagi | Masih terkunci (penghitung persisten) |
| SEC-T32 | `ss -ltnp` + `nmap -p- <ip-node>` dari LAN | Tidak ada port terbuka |
| SEC-T33 | `grep` kunci/token di `localStorage`, IndexedDB, log, `ps` | Tidak ditemukan |
| SEC-T34 | Manifest/perintah dengan tanda tangan salah, `serial` lama, audiens salah, kedaluwarsa, `command_id` ulang | Semua ditolak (uji kontrak + `server-sim`) |
| SEC-T35 | Server dengan CA berbeda / SAN salah | Koneksi ditolak |
| SEC-T36 | Iframe konten (origin asing) memanggil `http://127.0.0.1:5174/__sign` dan `/__state/identity` | Ditolak (token/Origin/Host) |
| SEC-T37 | DNS rebinding ke `127.0.0.1:5174` | `Host` tidak cocok → ditolak |
| SEC-T38 | Kiosk escape: daftar pintasan ND-14, klik kanan, drag URL, `chrome://`, `view-source:`, `file://` | Tidak ada akses; peramban tidak keluar |
| SEC-T39 | USB: flashdisk, adaptor Ethernet USB, keyboard asing | Penyimpanan/jaringan ditolak; keyboard hanya meminta PIN |
| SEC-T40 | Hak: `systemd-analyze security signage-node` | Skor ≤ 2.5 (EXPOSURE) |
| SEC-T41 | Egress dari UID `signage-ui` ke LAN/Internet (profil strict) | Terblokir |
| SEC-T42 | Updater: artefak tanpa/dengan tanda tangan salah, versi lebih lama | Ditolak; (selama dinonaktifkan: tidak ada pengecekan) |
| SEC-T43 | `lynis audit system` | Skor kerasan ≥ 75 dan tanpa temuan kritikal |
| SEC-T44 | Pencurian node: cabut di CMS | Node kehilangan akses ≤ 2 dtk (WS) / pada kontak berikutnya |

## 6. Prosedur fisik dan operasional
Perangkat dipasang dalam enklosur/ruang terkunci; keyboard USB hanya dipasang teknisi saat setup dan dilepas; label aset dan catatan serial; saat teknisi selesai, `signage-maintenance off`; pelaporan kehilangan → cabut perangkat (server §4). Rotasi token otomatis 90 hari (SC-15); tinjau `reports/keamanan-<kuartal>.md`.
