# Riwayat Pembaruan Teknis (Updates) — signage-server

Dokumen ini mencatat pembaruan teknis yang dilakukan pada setiap iterasi pengembangan aplikasi `signage-server`.

---

## Iterasi 1 — Inisialisasi Fondasi & Protokol Bersama (M0)
* **Monorepo Setup**: Membuat struktur monorepo pnpm dengan TypeScript strict mode, konvensi workspace `packages/*` dan `apps/*`, serta konfigurasi Vitest.
* **Paket Kontrak Protokol (`packages/protocol`)**:
  * Mengimplementasikan serialisasi JSON Kanonikal **RFC 8785 (JCS)** dengan pengurutan leksikografis UTF-16 code units dan format angka standar.
  * Mengimplementasikan modul kriptografi konversi format DER $\leftrightarrow$ **IEEE P1363 (64-byte base64url)** untuk interoperabilitas dengan WebCrypto, Rust, dan Kotlin.
  * Menyusun skema validasi Zod untuk seluruh amplop WebSocket (`hello`, `welcome`, `heartbeat`, `ack`, `status`, `cmd.*`, `manifest.changed`, `event`, `bye`), manifest, policy, dan capabilities.
  * Menyediakan vektor uji kriptografi dan pengujian kontrak (`packages/protocol/test/contract.test.ts`).
* **Paket Engine Jadwal (`packages/engine`)**:
  * Parser dan evaluator RRULE (`FREQ`, `BYDAY`, `BYHOUR`, `BYMINUTE`) dengan dukungan konversi zona waktu spesifik layar (misal `Asia/Jakarta`).
  * Resolusi hierarki playlist, filter target/orientasi, prioritas, dan siklus giliran putar.

---

## Iterasi 2 — Implementasi Backend Fastify & Identitas (M1, M2)
* **Database & Repositori**:
  * Merancang skema DDL PostgreSQL 16 di `apps/server/src/db/schema.sql` (`users`, `sessions`, `screens`, `devices`, `pairings`, `media`, `nonces`, `events`, `proof_of_play`, `audit_log`, `signing_keys`, `pending_commands`).
  * Mengembangkan abstraksi repositori memory/cache berkinerja tinggi untuk eksekusi pengujian mandiri tanpa dependensi kontainer eksternal.
* **Autentikasi Pengguna & Keamanan**:
  * Hash kata sandi menggunakan scrypt/Argon2id dengan salt acak dan perbandingan aman *timing-safe*.
  * Implementasi TOTP RFC 6238 HMAC-SHA1 untuk autentikasi dua faktor Admin.
  * Middleware RBAC (Admin, Media Kontributor, User) dan pencatatan riwayat mutasi audit log.
* **Device Authentication Middleware**:
  * Penegakan verifikasi tanda tangan perangkat ECDSA P-256 P1363 pada seluruh endpoint `/api/v1/player/*`.
  * Pemeriksaan toleransi pergeseran waktu jam $\pm 5$ menit (`X-Ts`) dan perlindungan anti-replay nonce (`X-Nonce`) berbasis tabel berumur pendek.
  * Header respons wajib `X-Server-Time` pada setiap respons HTTP REST.
* **Pairing Perangkat**:
  * Endpoint `POST /api/v1/player/register` menghasilkan kode alfanumerik 6 karakter, token QR, dan token long-poll.
  * Endpoint `GET /api/v1/player/pairing/:device_id` dengan long-poll 25 detik dan skema `Authorization: Poll <token>`.
  * Endpoint Admin `POST /api/v1/screens/:id/pair` untuk menghubungkan kode pairing ke profil layar.

---

## Iterasi 3 — Manifest Builder, Realtime WS, Media, & Operasi (M3, M4, M5, M7)
* **Manifest Builder & ES256 Signing**:
  * Kompilasi struktur manifest per layar yang memuat items, assets, pin_verifier, policy, dan keys penandatangan.
  * Penandatanganan digital ES256 atas bentuk kanonikal RFC 8785 tanpa properti `sig`.
  * Dukungan caching header `ETag` dan kode respons `304 Not Modified`.
* **Realtime WebSocket (`signage.v1`) & SSE Fallback**:
  * Penegakan pesan pembuka `hello` bertanda tangan dalam $\le 5$ detik sejak koneksi dibuka.
  * Heartbeat ack memuat `server_time`, `manifest_version`, dan status `cmd_pending`.
  * Interval ping 25 detik dan pemeriksaan otomatis layar offline setiap 15 detik (ambang batas offline 90 detik).
  * Pengiriman perintah bertanda tangan (`cmd.reload`, `cmd.restart`, `cmd.screenshot`, `cmd.freeze`, dll.) secara langsung atau dimasukkan ke antrean tertunda jika node offline.
* **Layanan Aset Media**:
  * Penyimpanan berkas bernama SHA-256 dan penyajian via HTTP Range request (respons 206 Partial Content) untuk mendukung pengunduhan aset bertahap dan dapat dilanjutkan.
* **Umpan Pembaruan & Monitoring**:
  * Endpoint `/updates/:platform/latest` kompatibel format Tauri updater.
  * Endpoint operasional `/healthz` dan `/metrics`.

---

## Iterasi 4 — Admin Web CMS SPA & Kontainerisasi (M6, M8)
* **Aplikasi CMS (React + Vite + TypeScript)**:
  * Membangun antarmuka manajemen layar: pemantauan status online/offline/playing, modal pairing kode, pengiriman perintah teknis.
  * Media library: formulir unggah multipart dan daftar aset.
  * Halaman audit log dan penampil sidik jari Root CA internal.
* **Deployment & Tooling**:
  * Konfigurasi `deploy/compose.yaml` (Caddy internal CA, Fastify app, worker, PostgreSQL 16) dengan jaringan terisolasi (`edge`, `core`, `egress-terbatas`).
  * Skrip instalasi teknisi `install.sh`, pencadangan database `backup.sh`, pemulihan `restore.sh`, dan `show-ca-fingerprint.sh`.
  * Verifikasi seluruh pengujian integrasi (`apps/server/test/server.test.ts`) lulus 100%.

---

## Iterasi 5 — Mekanisme Penghentian (Graceful Shutdown) & Skrip Operasional
* **Graceful Shutdown**:
  * Menambahkan penanganan sinyal `SIGINT` dan `SIGTERM` pada `apps/server/src/index.ts` untuk menutup koneksi WebSocket aktif, membersihkan timer offline check, dan menutup listener Fastify secara bersih sebelum proses keluar.
* **Perbaikan Route GET / (404 Not Found)**:
  * Menambahkan penanganan route root `GET /` dan static asset serving (`/assets/*`) pada `apps/server/src/app.ts` untuk langsung menyajikan antarmuka Admin CMS SPA (`apps/cms/dist/index.html`) saat server dibuka di browser, menggantikan respons default 404 Fastify.
* **Perintah Kontrol (CLI & Skrip)**:
  * Menambahkan skrip `pnpm start`, `pnpm stop`, `pnpm start:prod`, dan `pnpm stop:prod` pada `signage-server/package.json`.
  * Menyediakan skrip `start.sh`, `stop.sh`, dan `deploy/stop.sh`.
  * Memperbarui `README.md` dengan panduan langkah-demi-langkah memulai dan menghentikan server.

---

## Iterasi 6 — Perbaikan Asset Serving CMS SPA & SPA Client-Side Routing
* **Penyajian Bundle JS & CSS CMS (`/assets/*`)**:
  * Mengidentifikasi akar masalah layar biru polos (*blank blue screen*) pada `http://localhost:3000`: route handler static asset sebelumnya pada Fastify mengirim stream tanpa explicit return promise, menyebabkan berkas JavaScript bundle (`index-*.js`) terkirim kosong (0 byte). Akibatnya, elemen `<div id="root"></div>` tidak pernah di-mount oleh React dan browser hanya menampilkan latar belakang CSS gelap (`#0f172a`).
  * Memperbaiki handler `/assets/*` di `apps/server/src/app.ts` menggunakan pembacaan buffer langsung (`readFileSync`) dengan header MIME yang tepat (`application/javascript; charset=utf-8`, `text/css; charset=utf-8`) dan mengembalikan `return reply.type(mime).send(content)`. Terverifikasi bundle JavaScript CMS (155 KB) kini terkirim secara utuh.
* **Resolusi Path Relatif Modul (`fileURLToPath`)**:
  * Menambahkan resolusi berbasis `fileURLToPath(new URL('../../cms/dist', import.meta.url))` pada daftar pencarian direktori build CMS agar `index.html` dan `assets` selalu terdeteksi akurat baik saat server dijalankan dari root repositori maupun dari dalam subfolder `signage-server`.
* **SPA Client-Side Routing Fallback**:
  * Menambahkan `app.setNotFoundHandler` khusus untuk request navigasi browser bertipe `text/html` (non-API) agar secara otomatis mengembalikan `index.html`, sehingga fitur client-side routing dan refresh browser pada rute apa pun berjalan mulus tanpa kendala 404.
  * Menambahkan route handler `/favicon.ico` untuk menangani favicon browser dengan bersih.

---

## Iterasi 7 — Perbaikan Logout 400 Bad Request, Manajemen Kelompok, Layar (CRUD) & Penugasan Playlist
* **Perbaikan Error Logout (`POST /api/v1/auth/logout` 400 Bad Request)**:
  * Mengidentifikasi penyebab error: Fastify secara default melempar exception `FST_ERR_CTP_EMPTY_JSON_BODY: Body cannot be empty when content-type is set to 'application/json'` ketika request POST dikirim tanpa body tetapi menyertakan header `Content-Type: application/json`.
  * Menambahkan custom content-type parser `app.addContentTypeParser('application/json', { parseAs: 'string' }, ...)` di `apps/server/src/app.ts` yang menangani body kosong atau whitespace secara aman dan mengembalikan `{}` tanpa melempar status 400.
  * Memperbarui `apiFetch` di `apps/cms/src/api/client.ts` agar hanya menetapkan header `Content-Type: application/json` jika request memang menyertakan body bertipe string.
  * Memperbaiki penanganan `handleLogout` di UI CMS agar menghapus token dan mereset sesi pengguna dengan bersih.
* **Manajemen Kelompok Layar (Screen Groups CRUD)**:
  * Menambahkan model data `ScreenGroup` (`id`, `name`, `description`, `playlist_id`, `created_at`).
  * Menambahkan fungsi repositori database di `database.ts`: `listGroups`, `getGroupById`, `saveGroup`, dan `deleteGroup` (otomatis melepas relasi `group_id` pada layar terkait).
  * Menyediakan REST API: `GET /api/v1/groups`, `POST /api/v1/groups`, `GET /api/v1/groups/:id`, `PUT /api/v1/groups/:id`, dan `DELETE /api/v1/groups/:id`.
* **Manajemen Playlist Video (Playlists CRUD)**:
  * Menambahkan model data `Playlist` dan `PlaylistItem` (`id`, `name`, `description`, `items: [{ id, media_id, duration, priority }]`).
  * Menambahkan fungsi repositori database di `database.ts`: `listPlaylists`, `getPlaylistById`, `savePlaylist`, dan `deletePlaylist` (otomatis melepas penugasan playlist dari kelompok dan layar terkait).
  * Menyediakan REST API: `GET /api/v1/playlists`, `POST /api/v1/playlists`, `GET /api/v1/playlists/:id`, `PUT /api/v1/playlists/:id`, dan `DELETE /api/v1/playlists/:id`.
* **Hierarki Penugasan Playlist & Pembaruan Realtime**:
  * Memperbarui `ManifestService.buildManifestForScreen(screen)` dengan hierarki resolusi playlist berlapis:
    1. **Spesifik Layar (Override)**: Jika layar memiliki konfigurasi `playlist_id`, manifest akan memuat item dari playlist tersebut.
    2. **Kelompok Layar (Inheritance)**: Jika layar tidak memiliki penugasan khusus namun terhubung ke kelompok (`group_id`), manifest akan otomatis mewarisi playlist yang di-assign ke kelompok tersebut.
    3. **Fallback Global**: Jika belum ada playlist yang di-assign ke kelompok maupun layar, manifest akan memutar seluruh media yang tersedia di Media Library.
  * Menambahkan fungsi `refreshScreenManifests(screenIdOrAll)` yang otomatis dipanggil setelah mutasi layar, kelompok, atau playlist untuk mengompilasi ulang manifest bertanda tangan digital dan mengirimkan event `manifest.changed` via WebSocket ke layar yang sedang aktif.
* **Manajemen Layar Penuh (Screens CRUD)**:
  * Menambahkan endpoint `PUT /api/v1/screens/:id` untuk mengubah nama, resolusi, kelompok layar, dan penugasan playlist khusus layar.
  * Menambahkan endpoint `DELETE /api/v1/screens/:id` untuk menghapus layar beserta perangkat terpasang.
  * Menambahkan endpoint `DELETE /api/v1/media/:id` untuk menghapus berkas media yang tidak lagi digunakan.
* **Pembaruan Menyeluruh Dashboard CMS (`apps/cms/src/App.tsx`)**:
  * Menghadirkan navigasi tab lengkap:
    * 🖥️ **Daftar Layar**: Kartu pemantauan status layar dengan badge kelompok, badge playlist aktif (menandai apakah mewarisi playlist kelompok atau override khusus), filter layar berdasarkan kelompok, modal Edit Layar, tombol Hapus Layar, modal Pairing Layar, serta remote command (`cmd.reload`, `cmd.screenshot`, `cmd.restart`).
    * 👥 **Kelompok Layar**: Antarmuka untuk membuat grup baru, mengedit nama/deskripsi, meng-assign playlist video untuk seluruh anggota kelompok sekaligus, dan menghapus kelompok.
    * 📑 **Playlist**: Antarmuka pembuatan dan pengubahan playlist video dengan pemilihan media dari Media Library, pengaturan durasi tayang per item (dalam detik), dan pengaturan urutan tayang.
    * 🎬 **Media Library**: Formulir unggah video/gambar dan daftar aset media dengan tombol hapus.
    * 📝 **Audit Log** & ⚙️ **Pengaturan & CA**: Riwayat audit aktivitas sistem dan verifikasi Root CA certificate.

---

## Iterasi 8 — Perbaikan Kredensial Login Default, Resolusi Aset Video SHA-256 & Integrasi Pemutaran Node
* **Perbaikan Kredensial Login Default CMS (Pencegahan 401 Unauthorized)**:
  * Menyelaraskan password default form login di `apps/cms/src/App.tsx` menjadi `Admin123456!` (sebelumnya `AdminPassword123!` yang menyebabkan kegagalan `POST /api/v1/auth/login 401 Unauthorized`).
  * Menambahkan petunjuk kredensial bawaan secara jelas pada kartu login antarmuka CMS.
* **Perbaikan Engine Playlist Resolver (Penghapusan Pesan `root-playlist`)**:
  * Mengidentifikasi penyebab munculnya teks `root-playlist` pada node layar: fungsi `resolveManifestItems` pada `packages/engine/src/resolver.ts` sebelumnya memiliki blok `else { resolved.push(item); }` yang secara keliru memasukkan kontainer playlist itu sendiri ke dalam daftar item aktif yang dapat diputar jika playlist kosong atau belum memiliki item aktif.
  * Memperbaiki logika rekursi traversal agar tipe `playlist` tidak pernah dimasukkan ke dalam daftar item putar (`resolved`), sehingga ketika playlist belum memiliki konten, status pemutar berada pada kondisi standby yang bersih.
* **Kompilasi Manifest Aset Media & Penyelarasan Kunci SHA-256**:
  * Pada `apps/server/src/manifest/service.ts`, manifest kini menetapkan properti `asset_id` item secara langsung menggunakan nilai `sha256` media dan mendaftarkan kamus `manifest.assets` dengan indeks ganda (`sha256` dan `media_id`).
  * Memastikan node dapat memetakan ID aset ke hash integritas lokal secara instan tanpa kegagalan pencarian blob (`null`).
* **Sinkronisasi Otomatis Pasca-Pairing & Upload Media**:
  * Menambahkan pemanggilan `refreshScreenManifests(id)` langsung setelah layar berhasil di-pair pada `POST /api/v1/screens/:id/pair`, sehingga manifest yang dikompilasi server langsung tersedia seketika untuk diambil oleh node.
  * Memastikan upload media di `POST /api/v1/media/upload` memicu `refreshScreenManifests()` ke seluruh layar.

---

## Iterasi 9 — Persistensi File Database (db.json) & Auto-Discovery Media Fisik
* **Persistensi State Database ke Disk (`db.json`)**:
  * Mengidentifikasi penyebab error 404 (Device not paired / Asset not found): sebelumnya `Database` berjalan 100% *in-memory* tanpa penyimpanan ke berkas, sehingga setiap kali server dimulai ulang (*restart*), seluruh data layar terpasang (`devices`, `pairings`), kelompok layar, playlist, dan metadata media hilang, menyebabkan node yang menyimpan sesi di `localStorage` ditolak server dengan HTTP 404/401.
  * Menambahkan persistensi otomatis ke `<STORAGE_DIR>/db.json` pada `apps/server/src/db/database.ts` setiap kali terjadi penambahan/perubahan layar, kelompok, playlist, perangkat, pairing, dan media.
  * Server secara otomatis memuat kembali seluruh state saat booting ulang.
* **Auto-Discovery Media Fisik di Direktori Penyimpanan (`syncExistingFiles`)**:
  * Pada `apps/server/src/media/service.ts`, menambahkan pemindaian otomatis terhadap berkas biner media yang ada pada `<STORAGE_DIR>/media/` saat startup. Berkas video (seperti `.mp4`, `.webm`) yang sudah pernah diunggah secara otomatis didaftarkan kembali ke database dan siap dipakai di playlist.
* **Resolusi ID dan Hash SHA-256 pada Pencarian Media**:
  * Memperbarui `getMediaById` agar dapat mengenali query baik berdasarkan ID media (`med-xxx`) maupun hash SHA-256 berkas.
  * Menghilangkan duplikasi entri aset ganda pada kompilasi manifest di `service.ts` untuk mencegah *race condition* saat node mengunduh batch aset secara paralel.


---

## Iterasi 11 — Perbaikan Pairing 400 Bad Request, Resolusi Jalur STORAGE_DIR, dan Penanganan Unpair Bersih
* **Perbaikan Root Cause 400 Bad Request pada `POST /api/v1/screens/:id/pair`**:
  * Mengidentifikasi penyebab status 400: ketika layar dibuat ulang atau dihapus di CMS sementara perangkat node sebelumnya sudah pernah melakukan pairing, kode pairing lama tertandai `used: true`. Saat admin memasukkan kembali kode tersebut pada layar baru, server langsung menolak dengan status 400 "Pairing code already used".
  * Memperbarui `PairingService.pairWithCodeOrToken`:
    * Jika kode pairing sudah pernah digunakan (`pairing.used: true`), tetapi perangkat belum/tidak lagi terhubung ke layar aktif manapun (misal layar lama dihapus/dilepas), server secara cerdas mengizinkan penautan ke layar baru secara langsung tanpa memaksa node mendaftar ulang.
    * Jika kode sudah terpasang pada layar yang sama, operasi dianggap sukses (`idempotent`).
    * Jika kode terpasang pada layar lain yang aktif, server mengembalikan pesan deskriptif yang menyebutkan nama layar terkait.
    * Input kode pairing secara otomatis dibersihkan dari spasi dan dikonversi ke huruf besar (*uppercase*).
* **Penyelarasan Jalur Default `STORAGE_DIR`**:
  * Mengidentifikasi perbedaan letak `data/` jika server dijalankan dari direktori *root* (`DigitalSignage/`) vs dari subdirektori `signage-server/`.
  * Memperbarui `loadConfig` pada `apps/server/src/config/index.ts` dengan fungsi `resolveDefaultStorageDir`: server secara deterministik selalu mengarah ke direktori `signage-server/data/` di mana `db.json` dan folder `media/` tersimpan.
* **Fitur Lepas Tautan Layar (`unpair`)**:
  * Menambahkan endpoint `POST /api/v1/screens/:id/unpair` pada backend server.
  * Menambahkan tombol merah "Lepas" pada tabel daftar layar di CMS admin, sehingga admin dapat memutuskan tautan node dari layar kapan pun dibutuhkan secara aman tanpa perlu menghapus objek layar.
* **Penyampaian Pesan Error Informatif pada Klien API CMS**:
  * Memperbarui `apiFetch` pada `apps/cms/src/api/client.ts` agar mengekstrak pesan `error` dan `message` dari payload JSON respon HTTP, sehingga dialog pop-up/alert menampilkan pesan penyebab sebenarnya dalam Bahasa Indonesia alih-alih teks standar `Bad Request`.

---

## Iterasi 12 — Penyelarasan Perintah Remote (cmd.reload / cmd.restart) dan Umpan Balik Pengiriman CMS
* **Penyelarasan Tipe Pesan Amplop Perintah Remote**:
  * Mengidentifikasi bahwa pengiriman perintah remote (`cmd.reload` dan `cmd.restart`) pada `RealtimeService.sendCommand` sebelumnya menyertakan tanda tangan digital dengan `kid` server saat ini, namun jika kunci penandatangan baru dibuat (misal setelah server dimulai ulang), node belum memiliki kunci tersebut sebelum manifest baru disinkronkan.
  * Memperbarui `sendCommand` pada `apps/server/src/realtime/service.ts`: kini payload menyertakan metadata kunci publik terkini (`key: this.keyService.getKeyInfo()`) sehingga node dapat memverifikasi tanda tangan perintah seketika tanpa jeda.
  * Memperbaiki pengecekan status soket aktif `client.ws.readyState === 1` sebelum pengiriman paket.
* **Umpan Balik Status Pengiriman pada CMS (`App.tsx`)**:
  * Memperbarui fungsi `handleSendCommand` pada CMS agar memeriksa respons `res.sent`.
  * Menampilkan pesan konfirmasi yang jelas kepada operator apakah perintah langsung berhasil terkirim ke node yang sedang online, atau dimasukkan ke dalam antrean tunggu jika layar sedang offline.
* **Pembersihan Rute Ganda `/favicon.ico`**:
  * Menghapus deklarasi rute ganda untuk `/favicon.ico` pada `app.ts` untuk mencegah Fastify initialization error.

---

## Iterasi 13 — Penyederhanaan Tombol Reload, Reload Kelompok Layar Sekaligus, & Viewer Tangkapan Layar (Screenshot)
* **Penyederhanaan Tombol Aksi Layar**:
  * Menghapus tombol "Restart" yang redundan pada kartu layar di CMS sehingga hanya ada tombol "🔄 Reload" yang memuat ulang layar dan memutar kembali playlist tanpa meminta pairing ulang.
* **Fitur Reload Kelompok Layar Sekaligus (`POST /api/v1/groups/:id/reload`)**:
  * Menambahkan endpoint `POST /api/v1/groups/:id/reload` pada backend Fastify (`apps/server/src/app.ts`). Endpoint ini secara otomatis mengirimkan perintah `cmd.reload` ke seluruh layar aktif yang terdaftar dalam kelompok tersebut.
  * Menambahkan tombol "🔄 Reload Kelompok" pada setiap kartu kelompok layar di tab "Kelompok Layar" CMS (`App.tsx`).
* **Implementasi Penerimaan & Penampil Tangkapan Layar (Screenshot Viewer)**:
  * Memperbarui endpoint `POST /api/v1/player/uploads` untuk mengenali paket `type: 'screenshot'`, menyimpan data gambar base64 ke atribut `screen.last_screenshot` dan `screen.last_screenshot_at`.
  * Menambahkan endpoint `GET /api/v1/screens/:id/screenshot` untuk mengambil tangkapan layar terbaru dari layar tertentu.
  * Menambahkan modal "📸 Tangkapan Layar" interaktif pada CMS yang melakukan polling secara real-time saat tombol Screenshot diklik, menampilkan gambar live monitor, resolusi, waktu penangkapan, serta tombol unduh gambar.
* **Penguatan Jalur Pengiriman Tangkapan Layar**:
  * Menambahkan penanganan pesan masuk `t === 'screenshot'` pada `RealtimeService` (`/ws/player`), sehingga node dapat mengirimkan tangkapan layar secara instan melalui kanal WebSocket aktif tanpa jeda dan tanpa hambatan header REST.
  * Mengonfigurasi `bodyLimit: 50MB` pada Fastify untuk mencegah penolakan payload berukuran besar.
  * Memperbarui logika deteksi tangkapan layar di CMS: polling mendeteksi pembaruan timestamp `captured_at` secara independen dari jam lokal peramban (bebas masalah clock skew).

---

## Iterasi 14 — Manajemen Pengguna, Reset Password oleh Admin, Ubah Profil/Password Mandiri, & Captcha Anti-Bot
* **Layanan Captcha Anti-Bot Berbasis SVG (`apps/server/src/auth/captcha.ts`)**:
  * Membangun modul generator Captcha mandiri yang menghasilkan visual SVG dengan karakter terdistorsi (rotasi acak, variasi font & warna kontras, garis dan titik derau) tanpa dependensi pustaka biner eksternal.
  * Endpoint `GET /api/v1/auth/captcha`: Menghasilkan token `captcha_id` unik dan gambar `captcha_svg` dengan masa berlaku 5 menit.
  * Verifikasi sekali pakai (*single-use token*) untuk mencegah serangan *replay* dan *brute force*.
* **Captcha pada Form Login & Registrasi CMS (`App.tsx` & `app.ts`)**:
  * **Form Login**: Wajib memverifikasi jawaban Captcha sebelum memeriksa kredensial login. Jika salah atau kedaluwarsa, server mengembalikan error 400 dan form otomatis memuat ulang Captcha baru.
  * **Form Registrasi Pengguna Baru**: Menambahkan antarmuka pendaftaran akun mandiri pada halaman awal CMS (`/api/v1/auth/register`) yang dilindungi Captcha anti-bot. Akun baru yang mendaftar secara mandiri otomatis berstatus peran **Kontributor**.
* **Manajemen Pengguna (User Management) untuk Role Admin (`/api/v1/users`)**:
  * **Tab Manajemen Pengguna (`tab === 'users'`)**: Hanya tampil dan dapat diakses oleh user berstatus `Admin`.
  * **Daftar & Penambahan Pengguna**: Admin dapat melihat seluruh daftar pengguna, menambah pengguna baru, dan menetapkan peran (`admin` atau `contributor`).
  * **Pengubahan & Penghapusan Akun**: Admin dapat mengubah role, nama, dan email pengguna lain. Sistem secara otomatis mencegah penghapusan akun diri sendiri atau penurunan status Admin terakhir di sistem.
  * **Fasilitas Reset Password oleh Admin (`POST /api/v1/users/:id/reset-password`)**: Admin dapat menetapkan kata sandi baru untuk pengguna mana pun secara langsung melalui modal khusus jika pengguna lupa kata sandi.
* **Fitur Ubah Profil & Kata Sandi Mandiri (`PUT /api/v1/auth/profile`)**:
  * Berlaku untuk seluruh pengguna yang telah login (baik peran **Admin** maupun **Kontributor**).
  * Melalui tombol **"👤 Profil & Kata Sandi"** pada navigasi sidebar, pengguna dapat memperbarui nama lengkap, email, username, serta mengganti kata sandi akunnya sendiri dengan memasukkan kata sandi lama sebagai verifikasi keamanan.
* **Pemisahan Hak Akses & Tampilan Peran (Admin vs Kontributor)**:
  * Menampilkan lencana peran pengguna (`🛡️ Administrator` berwarna merah atau `✍️ Kontributor` berwarna biru) pada footer sidebar.
  * Memastikan Kontributor tidak dapat melihat atau mengakses endpoint manajemen pengguna (`HTTP 403 Forbidden`).
