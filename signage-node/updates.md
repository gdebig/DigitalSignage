# Riwayat Pembaruan Teknis (Updates) — signage-node

Dokumen ini mencatat pembaruan teknis yang dilakukan pada setiap iterasi pengembangan aplikasi `signage-node`.

---

## Iterasi 1 — Sinkronisasi Paket Protokol & Simulator Server (M0)
* **Paket Protokol Bersama (`packages/protocol`)**:
  * Menyalin paket kontrak protokol dan fixture uji yang identik dari repositori server untuk menjamin konsistensi antarmuka.
  * Menjalankan uji kepatuhan kontrak (`pnpm test:contract`) lulus 100%.
* **Paket Engine Jadwal Bersama (`packages/engine`)**:
  * Mengintegrasikan modul RRULE dan playlist resolver yang kompatibel dengan zona waktu dan format jadwal server.
* **Server Simulator (`tools/server-sim`)**:
  * Membangun mock server Fastify mandiri yang menyediakan endpoint register, pairing long-poll, manifest bertanda tangan, streaming aset, dan WebSocket `/ws/player`.
  * Mendukung simulasi mode kegagalan jaringan: `bad_signature` (kunci penandatangan palsu), `clock_skew` (waktu server melompat 10 menit), dan `block_ws` (penolakan koneksi WebSocket untuk menguji mekanisme fallback).

---

## Iterasi 2 — Player Core Universal (M1, M2, M3, M7)
* **Clock Manager (`clock.ts`)**:
  * Pelacakan offset waktu server berbasis perhitungan titik tengah *Round-Trip Time* (RTT) untuk memastikan sinkronisasi jam dan waktu penandatanganan `X-Ts` tepat waktu.
* **Auth & Signer (`signer.ts`)**:
  * Generator header REST bertanda tangan format IEEE P1363 (64-byte base64url) atas string `METHOD\nPATH\nX-Ts\nX-Nonce\nhex(SHA-256(body))`.
  * Verifikator tanda tangan ES256 server pada manifest dan pesan perintah remote.
* **Connection Manager (`connection.ts`)**:
  * Pengendali koneksi keluar (*outbound-only*).
  * Pengiriman handshake `hello` bertanda tangan dalam $\le 5$ detik.
  * Reconnection backoff eksponensial (1, 2, 4.. maks 60 detik dengan jitter 20%).
  * Mekanisme fallback otomatis bertingkat: WebSocket $\to$ Server-Sent Events (SSE) $\to$ Polling periodik 30 detik, serta pencoba ulang berkala untuk memulihkan koneksi WebSocket setiap 5 menit.
* **Telemetry Manager (`telemetry.ts`)**:
  * Heartbeat loop 30 detik ($\pm 10\%$ jitter).
  * Antrean event offline berkapasitas 1000 item berprinsip FIFO (menghapus entri tertua saat penuh) dan pengiriman ulang secara idempoten via `Idempotency-Key`.
* **Sync Engine (`sync.ts`)**:
  * Pengecekan manifest bersyarat berbasis `If-None-Match` (ETag).
  * Validasi tanda tangan kriptografis server; menolak manifest yang rusak/salah tanda tangan dan mencatat event `manifest_reject` seraya tetap menayangkan manifest sah sebelumnya.
  * Diff aset media dan pengunduhan paralel (konkurensi 2) dengan HTTP Range request.
  * Validasi integritas hash SHA-256 setiap berkas aset.
  * **Aktivasi Atomik**: Manifest aktif hanya diganti ketika seluruh aset telah berhasil diunduh dan terverifikasi.
  * Pembersihan otomatis (*garbage collection*) untuk aset yang tidak lagi dirujuk.
* **Lock Manager (`lock.ts`)**:
  * Pembuatan dan verifikasi verifier PIN berbasis PBKDF2-SHA256 (600.000 iterasi).
  * Pembatasan keamanan: 5 kali kesalahan input PIN memicu penguncian layar selama 5 menit beserta backoff eksponensial.
* **Command Handler & Renderer (`command.ts`, `renderer.ts`)**:
  * Eksekutor perintah `cmd.reload`, `cmd.restart`, `cmd.screenshot`, `cmd.freeze`, `cmd.reset`, `cmd.migrate`.
  * HTML5 Renderer yang memastikan satu pemutar video aktif, volume sesuai kebijakan server (`policy.volume`), dan audio aktif default melalui port HDMI.

---

## Iterasi 3 — Platform Shells & Cadangan Web (M4, M5, M6)
* **Desktop Shell Tauri 2 (`apps/desktop`)**:
  * Konfigurasi Tauri 2 di `src-tauri/tauri.conf.json` dengan mode fullscreen kiosk dan Content Security Policy (CSP) ketat.
  * Manifest Rust `Cargo.toml` dan `src/main.rs` yang mengintegrasikan verifikasi TLS pinning cert CA internal, rusqlite, keyring keystore, dan updater plugin.
* **Android Kiosk Shell (`apps/android`)**:
  * Konfigurasi `AndroidManifest.xml` dengan kategori `android.intent.category.HOME` dan `DEFAULT` untuk menjadikannya launcher kiosk bawaan saat booting.
  * Implementasi `MainActivity.kt` dengan `mediaPlaybackRequiresUserGesture = false` (autoplay media HDMI tanpa interaksi fisik) dan screen pinning `startLockTask()`.
* **Web Player / PWA Cadangan (`apps/web`)**:
  * Antarmuka web player cadangan di peramban yang menggunakan WebCrypto API (`CryptoKey` non-extractable) dan penyimpanan Blob lokal.
  * Layar setup teknisi dan penampil kode pairing 6 digit.

---

## Iterasi 4 — Pengujian & Verifikasi Lintas-Repo (M8)
* **Uji Siklus Penuh Lintas-Repo (`test/cross-repo.test.ts`)**:
  * Pengujian end-to-end terintegrasi antara `PlayerCore` dari repo node dan aplikasi backend dari repo server:
    1. Node mendaftar ke server dengan kunci publik ECDSA P-256 dan verifier PIN.
    2. Server menerbitkan kode pairing.
    3. Admin melakukan pairing layar di server.
    4. Node mengambil token perangkat dan kunci penandatangan publik server melalui polling.
    5. Node menarik manifest bertanda tangan ES256 dan memverifikasinya.
    6. Node mengunduh aset video dan memverifikasi integritas SHA-256.
    7. Node mengirimkan telemetri heartbeat dan server memperbarui status layar menjadi `playing`.
  * Seluruh 17 pengujian di `signage-node` dan pengujian kontrak lulus 100%.

---

## Iterasi 5 — Mekanisme Penghentian (Stop Commands) & Kontrol Player
* **Graceful Shutdown Simulator**:
  * Menambahkan penanganan `SIGINT` dan `SIGTERM` pada `tools/server-sim/src/index.ts` untuk penghentian simulator yang bersih.
* **Perbaikan Route GET / pada Server Simulator**:
  * Menambahkan route root `GET /` pada `tools/server-sim/src/index.ts` yang menampilkan halaman status dan panduan endpoint simulator secara visual di browser port 4000, serta tautan ke Web Player (port 5174).
  * Menambahkan konfigurasi `host: true` pada `apps/web/vite.config.ts` untuk memastikan akses universal ke player web.
* **Perintah Kontrol & Skrip Otomatisasi**:
  * Menambahkan skrip `pnpm start`, `pnpm stop`, `pnpm start:sim`, dan `pnpm stop:sim` pada `signage-node/package.json`.
  * Menyediakan skrip `start.sh` dan `stop.sh` untuk menghentikan semua proses node (Web Player, Simulator, Desktop Shell) dalam satu perintah.
  * Mendokumentasikan prosedur penghentian Kiosk desktop shell menggunakan keyboard fisik dan overlay PIN teknisi.
  * Memperbarui `README.md` dengan panduan operasional lengkap.

---

## Iterasi 6 — Perbaikan Pairing Setup Layar Web Player (Universal WebCrypto & URL Normalization)
* **PBKDF2 & Base64 Universal Tanpa Dependensi Node.js**:
  * Mengidentifikasi akar masalah tombol "Mulai Pasangkan Layar" tidak merespons di browser (`localhost:5174`): `LockManager.createVerifier` dan `base64UrlEncode` sebelumnya menggunakan objek `Buffer.from` dan `node:crypto.pbkdf2Sync` yang tidak didukung langsung oleh runtime peramban, menyebabkan `ReferenceError: Buffer is not defined` secara senyap sebelum permintaan registrasi HTTP dikirimkan.
  * Mengonversi kalkulasi PBKDF2-SHA256 pada `LockManager` menggunakan Web Cryptography API standar (`globalThis.crypto.subtle.deriveBits`), serta memperbarui fungsi `base64UrlEncode` / `base64UrlDecode` agar universal (`btoa` / `atob` di peramban dan `Buffer` di Node.js).
* **Normalisasi URL Server**:
  * Menambahkan logika auto-prefix `http://` dan pembersihan *trailing slash* pada input field URL server, sehingga input teknisi seperti `localhost:3000` (tanpa `http://`) secara otomatis dinormalisasi menjadi `http://localhost:3000` dan tidak diperlakukan oleh peramban sebagai path relatif ke port 5174.
* **Error Handling & Indikator Status Interaktif di UI**:
  * Menambahkan wadah error box visual `#setup-error` dan blok `try...catch` lengkap pada event handler tombol untuk menampilkan pesan error yang jelas jika koneksi server gagal atau data input tidak valid.
  * Menambahkan status tombol dinamis (menonaktifkan tombol dan mengubah teks status menjadi "Mendaftarkan layar...") serta spinner loading selama proses polling kode pairing.
  * Terverifikasi melalui pengujian pendaftaran bahwa kode pairing 6 karakter berhasil diterbitkan dari server (HTTP 201) dan tampil di antarmuka player.

---

## Iterasi 7 — Eliminasi Static Import node:crypto untuk Kompatibilitas Browser Vite
* **Penyebab Error Externalized Module di Peramban**:
  * Saat Vite menjalankan dev server (`http://localhost:5174/`), peramban memuat modul secara langsung sebagai ES Modules murni.
  * Deklarasi `import { createHash, ... } from 'node:crypto'` pada `packages/protocol/src/crypto.ts` dan `packages/player-core/src/signer.ts` menyebabkan Vite membuat stub Proxy browser-external yang langsung melempar error saat diakses: `Uncaught Error: Module "node:crypto" has been externalized for browser compatibility. Cannot access "node:crypto.createHash" in client code.`
* **Solusi Lazy Loading Modul Node.js**:
  * Mengubah `import { ... } from 'node:crypto'` menjadi `import type { KeyObject } from 'node:crypto'` yang sepenuhnya dihilangkan (*erased*) saat kompilasi ke JavaScript.
  * Mengakses fungsionalitas Node.js secara dinamis dan aman hanya pada saat runtime di lingkungan Node (`process.getBuiltinModule('node:crypto')`), sehingga kode peramban tidak lagi memiliki dependensi statis terhadap `node:crypto`.
  * Menggunakan generator nonce universal (`crypto.getRandomValues`) pada `SignerManager` menggantikan `randomBytes(8)`.
  * Menyediakan fallback nilai SHA-256 bawaan untuk string kosong pada REST signing di sisi peramban.
* **Hasil Verifikasi**:
  * Seluruh modul bundel web player (`apps/web`) kini 100% bebas dari statik import `node:crypto`.
  * Seluruh pengujian kontrak, unit, dan cross-repo (17 test di node dan 28 test di server) tetap lulus 100%.

---

## Iterasi 8 — Perbaikan Format Signature WebCrypto ECDSA pada Handshake WebSocket
* **Akar Masalah Kesalahan Format ASN.1 DER**:
  * Mengidentifikasi penyebab error `Invalid DER signature: missing sequence tag` saat `ConnectionManager.sendHello` mengirimkan frame pembuka WebSocket:
  * Fungsi `window.crypto.subtle.sign` dengan algoritma ECDSA P-256 pada standar W3C Web Cryptography API secara *native* menghasilkan tanda tangan langsung dalam format **IEEE P1363 (64 bytes: r || s)**, bukan format ASN.1 DER.
  * Pada `WebKeyStoreAdapter.signP1363`, kode sebelumnya berasumsi output `subtle.sign` adalah DER dan memanggil `derToP1363(sig)`. Karena byte pertama adalah komponen $r$ dan bukan tag `0x30` (DER Sequence), fungsi parser DER melempar exception `missing sequence tag`.
* **Solusi Penyesuaian Signature & Penguatan Parser**:
  * Memperbarui `WebKeyStoreAdapter.signP1363` di `apps/web/src/adapters/web.ts` untuk langsung meng-encode hasil `crypto.subtle.sign` via `base64UrlEncode` tanpa konversi DER yang berlebihan.
  * Menambahkan perlindungan pada fungsi `derToP1363` (`packages/protocol/src/crypto.ts`): jika buffer masukan sudah berukuran 64 byte dan tidak berawalan tag sequence `0x30`, buffer dikembalikan secara langsung (*pass-through* aman).
* **Verifikasi Handshake**:
  * Teruji bahwa tanda tangan yang dihasilkan oleh `WebKeyStoreAdapter` terverifikasi secara valid oleh fungsi verifikasi server (`verifyP1363`), sehingga proses handshake WebSocket `hello` $\to$ `welcome` berjalan sukses tanpa error.
  * Rebuild dan pengujian lintas paket lulus 100%.

---

## Iterasi 9 — Resolusi Pemutaran Video, Penghapusan Pesan `root-playlist` & Persistensi IndexedDB
* **Akar Masalah Munculnya Teks `root-playlist`**:
  * Fungsi `resolveManifestItems` pada `packages/engine/src/resolver.ts` memiliki percabangan `if (item.type === 'playlist' && item.children && item.children.length > 0) ... else { resolved.push(item); }`.
  * Ketika playlist baru dibuat dan belum memiliki item anak aktif, item kontainer bertipe `'playlist'` (`root-playlist`) secara keliru didorong ke daftar antrean putar aktif. Akibatnya, `Renderer.renderItem` mencoba merender playlist sebagai media dan menampilkan teks `<div class="signage-placeholder">root-playlist</div>`.
  * Memperbaiki logika rekursi traversal agar item bertipe `playlist` tidak pernah dimasukkan ke dalam daftar putar aktif, dan menambahkan tampilan standby berorientasi visual ("Layar Terhubung & Siap") jika belum ada playlist yang di-assign.
* **Resolusi Pemetaan Aset Kriptografis SHA-256 pada Renderer**:
  * Mengidentifikasi kegagalan video memutar pada node: `SyncEngine.downloadAsset` menyimpan blob aset ke dalam penyimpanan lokal menggunakan kunci `asset.sha256`. Sementara itu, `Renderer.renderItem` sebelumnya memanggil `storage.getAssetUri(item.asset_id)` dengan `media_id` (misal `media-xxx`), menyebabkan pencarian mengembalikan `null` dan elemen `<video>` terpasang dengan atribut `src=""` kosong.
  * Memperbarui `Renderer` untuk mengasosiasikan manifest aktif (`setManifest`) dan memetakan `item.asset_id` ke `asset.sha256`, serta menyediakan fallback ke URL streaming langsung jika belum tersedia di memori lokal.
  * Menambahkan atribut `muted autoplay loop playsinline onloadedmetadata="this.muted=false;..."` pada tag `<video>` untuk memenuhi kebijakan autoplay peramban modern tanpa terblokir.
* **Persistensi Aset Video Lintas Refresh via IndexedDB**:
  * Memperbarui `WebStorageAdapter` pada `apps/web/src/adapters/web.ts` dengan penyimpanan IndexedDB (`SignageAssetsDB`) sehingga berkas biner video tidak hilang ketika peramban di-refresh.
  * Memperbaiki logika `SyncEngine.syncManifest()`: bahkan saat server merespons dengan HTTP `304 Not Modified`, `SyncEngine` tetap memvalidasi bahwa seluruh aset biner benar-benar ada di penyimpanan lokal, dan mengunduh aset yang belum ada secara otomatis.
* **Integrasi Callback Antarmuka Player**:
  * Memperbarui `PlayerCore` dengan metode `setOnItemChange` untuk menyalurkan event perubahan item tayang ke antarmuka DOM web player tanpa merusak callback telemetri `now_playing` bawaan.

---

## Iterasi 10 — Perbaikan 404 Not Found, Penanganan MIME Video, Vite Proxy & Pemulihan Sesi Pairing
* **Penyebab Utama 404 Not Found pada Peramban Node**:
  * Ketika `storage.getAssetUri` belum selesai atau bernilai `null`, `Renderer.renderItem` sebelumnya secara keliru menggunakan string `assetMeta.url` (`/api/v1/player/assets/...`) sebagai nilai atribut `src` pada tag `<video>`. Karena peramban mengakses node pada port 5174, peramban mencoba meminta aset tersebut ke server dev Vite (`http://localhost:5174/api/...`) yang tidak memiliki rute backend, sehingga melempar status `404 Not Found`.
  * Memperbaiki `Renderer`: ketika blob video belum siap di penyimpanan lokal, renderer menampilkan indikator loading transisi visual ("Memuat konten video...") alih-alih merujuk URL relatif yang memicu 404.
* **Vite Proxy Passthrough (`vite.config.ts`)**:
  * Menambahkan konfigurasi *reverse proxy* pada `apps/web/vite.config.ts` untuk rute `/api` dan `/ws` yang diarahkan ke backend Fastify (`http://localhost:3000`), sehingga seluruh permintaan API atau WebSocket dari peramban tetap terhubung mulus.
* **Penetapan MIME Type Eksplisit pada Video Blob**:
  * Memperbarui antarmuka `StorageAdapter` dan implementasi `WebStorageAdapter.saveAsset` agar menerima `asset.mime` (misal `video/mp4`).
  * Pembuatan `new Blob([data], { type: mime })` dengan tipe MIME valid memungkinkan decoder video bawaan peramban Chrome, Edge, dan Firefox dapat langsung memutar video secara mulus tanpa kegagalan format.
* **Deteksi Layar Unpaired / Server Reset & Tombol Re-Setup**:
  * Menambahkan event `onDeviceUnpaired` pada `SyncEngine` saat permintaan manifest mengembalikan status 401 atau 404 (menandakan server di-reset atau perangkat dihapus).
  * Menambahkan tombol reset teknisi `⚙️ Setup Layar` pada antarmuka web player agar teknisi dapat memasangkan ulang layar kapan saja tanpa perlu membuka DevTools peramban untuk menghapus localStorage secara manual.
  * Menambahkan sinkronisasi manifest instan (*eager sync*) pada `PlayerCore.start()` sehingga player langsung mengambil playlist tanpa perlu menunggu siklus handshake WebSocket selesai.


---

## Iterasi 11 — Pemutusan Loop Permintaan Manifest, Manajemen State Player, dan Pemisahan Kartu Antarmuka
* **Penyebab Utama Loop Console Error (401/404 Polling Loop)**:
  * Mengidentifikasi akar masalah spam console `Layar belum dipasangkan atau server di-reset: Device not paired to any active screen`: pada `main.ts`, callback `player.setOnDeviceUnpaired` sebelumnya hanya menampilkan overlay DOM tanpa memanggil `player.stop()`. Akibatnya, instansi player lama tetap berjalan di latar belakang, terus mencoba koneksi WebSocket dan melakukan rekoneksi berulang setiap detik yang memicu callback unpair tanpa henti.
  * Memperbaiki `main.ts`: saat `onDeviceUnpaired` terpanggil, sistem segera memanggil `activePlayer.stop()`, menghapus `player_config` dari storage, dan mereset status secara tuntas sehingga seluruh proses background terhenti seketika.
* **Restrukturisasi DOM Antarmuka Setup Layar (`index.html` & `main.ts`)**:
  * Mengidentifikasi bug penimpaan DOM: sebelumnya antarmuka teknisi menimpa seluruh `setupOverlay.innerHTML` dengan kartu kode pairing, sehingga elemen form asal (input URL, nama node, PIN, dan tombol daftar) terhapus dari DOM secara permanen.
  * Memisahkan antarmuka menjadi dua kartu terstruktur di `index.html`: `#setup-form-card` (kartu input konfigurasi) dan `#setup-code-card` (kartu penampil kode pairing 6-karakter beserta spinner status persetujuan).
  * Menambahkan tombol "Batal / Buat Kode Baru" pada kartu penampil kode pairing agar teknisi dapat membatalkan polling atau membuat pendaftaran baru sewaktu-waktu.
* **Pembersihan Bersih Saat Tombol `⚙️ Setup Layar` Diklik**:
  * Menghentikan player aktif (`activePlayer.stop()`), menghapus kunci konfigurasi di `storage`, dan mengembalikan tampilan kartu form setup secara mulus tanpa memerlukan reload halaman paksa.

* **Pencegahan Race Condition Polling Pairing & Penanganan Abort WebSocket**:
  * Mengidentifikasi akar masalah `WebSocket is closed before the connection is established`: interval polling 2 detik (`setInterval`) sebelumnya mengirimkan permintaan HTTP long-poll (yang dapat menunggu hingga 30 detik di server) secara tumpang tindih (*overlapping*). Ketika pairing disetujui, multiple request yang sedang menunggu merespons hampir bersamaan, menyebabkan pemanggilan `startPlayer` berulang kali. Pemanggilan kedua mematikan pemutar pertama yang koneksi WebSocket-nya masih dalam proses *handshake* (`CONNECTING`), sehingga peramban memicu error abort.
  * Mengubah polling pairing menjadi fungsi loop sekuensial tunggal (`pollForPairing`) dengan pengaman `isStartingPlayer` agar permintaan berikutnya hanya dikirim setelah permintaan sebelumnya selesai.
  * Menambahkan flag `stopped` dan pelepasan listener event pada `ConnectionManager.stop()` sebelum memanggil `socket.close()`, mencegah pemicuan event `onclose` yang salah menjadwalkan rekoneksi pada pemutar yang sudah dihentikan.

---

## Iterasi 12 — Perbaikan Penanganan Perintah Remote (Reload / Restart) dan Auto-Reload Web Player
* **Perbaikan Penanganan Tipe Amplop Perintah (`cmd` & `cmd.*`) pada `connection.ts`**:
  * Mengidentifikasi akar masalah perintah remote dari CMS tidak bekerja: `PROTOCOL_CONTRACT.md` dan server mengirim tipe pesan `t = 'cmd.reload'` atau `t = 'cmd.restart'`, sedangkan `ConnectionManager.handleWsMessage` sebelumnya hanya mengecek `else if (t === 'cmd')`. Akibatnya, seluruh perintah remote dengan prefix `cmd.` diabaikan total dan callback `this.events.onCommand` tidak pernah terpanggil.
  * Memperbarui `connection.ts`: kini mengecek `t === 'cmd' || t.startsWith('cmd.')`, secara cerdas memisahkan metadata kunci penandatangan (`p.key`), memperbarui trusted key store (`this.signer.setServerSigningKeys([p.key])`), dan memverifikasi tanda tangan kriptografis perintah dengan aman.
* **Dukungan Callback Eksekusi Nyata pada `PlayerCore` dan `CommandHandler`**:
  * Menambahkan properti konfigurasi `commandCallbacks` pada `PlayerConfig` di `player.ts`.
  * Memperbarui default handler pada `PlayerCore`:
    * `cmd.reload`: Melakukan sinkronisasi manifest ulang (`syncManifest()`) dan memuat ulang halaman (`window.location.reload()`).
    * `cmd.restart`: Memuat ulang player/halaman secara langsung.
    * `cmd.freeze`: Mengubah status menjadi `frozen` atau `playing`.
    * `cmd.reset`: Mereset sesi dan konfigurasi lokal.
* **Integrasi Eksekusi Perintah pada Web Player (`main.ts`)**:
  * Menyediakan `commandCallbacks` pada inisialisasi `new PlayerCore(...)` di `apps/web/src/main.ts` sehingga ketika operator CMS mengklik tombol "Muat Ulang Layar" (Reload) atau "Mulai Ulang Pemutar" (Restart), peramban web player pada `http://localhost:5174` seketika memuat ulang secara otomatis.
* **Penyaringan Error Ekstensi Peramban**:
  * Menambahkan filter penanganan error global pada `apps/web/index.html` untuk mengabaikan error `Could not establish connection. Receiving end does not exist` yang bersumber dari ekstensi browser pihak ketiga (seperti ekstensi Adobe Acrobat) agar konsol pengembang tetap bersih.

---

## Iterasi 13 — Persistensi Kunci Kriptografi Node, Reload Tanpa Pairing Ulang, Tangkapan Layar Nyata, & Shortcut Ctrl+S
* **Penyebab Utama Layar Meminta Pairing Ulang Saat Reload**:
  * Mengidentifikasi bahwa `WebKeyStoreAdapter` sebelumnya membuat pasangan kunci ECDSA P-256 baru di memori setiap kali halaman dimuat ulang. Ketika halaman di-reload, node menggunakan kunci privat baru yang tidak cocok dengan kunci publik terdaftar di server, sehingga server merespons 401 Unauthorized dan memicu `onDeviceUnpaired` yang menghapus konfigurasi pairing.
  * Memperbarui `WebKeyStoreAdapter` (`adapters/web.ts`) untuk menyimpan pasangan kunci (JWK) ke `localStorage.device_key_pair_jwk`. Kunci privat dan publik dipertahankan secara persisten di peramban, sehingga reload halaman tidak pernah mengubah identitas kriptografis layar. Kunci hanya dihapus jika admin CMS mengklik tombol "Lepas" atau teknisi sengaja melakukan konfigurasi ulang dari node.
* **Pengambilan Tangkapan Layar Nyata dari Monitor (`captureScreenshot`)**:
  * Mengimplementasikan penangkapan frame video/gambar langsung dari elemen pemutar aktif (`displayContent`) menggunakan Canvas HTML5 (`drawImage`) pada `main.ts`.
  * Menghubungkan callback `onScreenshot` pada `PlayerCore`: setelah frame tertangkap dalam format base64 JPEG, node menandatangani dan mengunggahnya secara aman ke server via `POST /api/v1/player/uploads`.
  * Menambahkan pengiriman instan *dual-path* melalui WebSocket (`t === 'screenshot'`) bersamaan dengan upload REST, serta menambahkan isolasi penanganan error Canvas agar tangkapan layar kartu status selalu terkirim andal meskipun pemutar video sedang dalam proses inisialisasi.
* **Sembunyikan Tombol Setup & Shortcut Tombol `Ctrl+S`**:
  * Tombol `⚙️ Setup Layar` kini secara otomatis disembunyikan (`display: none`) begitu playlist berhasil dimuat dan ditayangkan.
  * Menambahkan listener pintasan keyboard global `Ctrl+S` (atau `Cmd+S`): teknisi dapat menekan `Ctrl+S` kapan saja untuk memunculkan kembali antarmuka konfigurasi / pairing layar.

---

## Iterasi 14 — Tombol Batal Setup Layar, Label Deskriptif Input Field, & Optimalisasi Tangkapan Layar
* **Tombol Pembatalan Setup Layar & Toggle Ctrl+S (`main.ts` & `index.html`)**:
  * Menambahkan tombol `#btn-cancel-setup` ("✕ Batal & Kembali ke Layar Signage") pada kartu setup formulir.
  * Tombol batal ini hanya tampil apabila layar sudah memiliki konfigurasi tersimpan (`savedConfig.deviceId`), memungkinkan pengguna atau teknisi membatalkan tampilan setup dan segera kembali ke pemutaran signage.
  * Memperbaiki logika pembukaan formulir (`showFormView`): tidak lagi mematikan pemutar aktif (`stopActivePlayer()`) saat dialog setup hanya dibuka untuk diperiksa, sehingga pemutaran video tetap berlangsung mulus di latar belakang.
  * Menekan `Ctrl+S` kembali saat dialog setup sedang terbuka akan menutup dialog setup secara otomatis (fitur toggle) dan melanjutkan penayangan layar.
* **Label Deskriptif pada Seluruh Field Formulir Setup (`index.html`)**:
  * Menambahkan elemen `<label for="...">` yang rapi dan terstruktur di atas setiap kolom input:
    * `URL Server CMS` (menghubungkan ke server pusat).
    * `Nama Layar Monitor` (identitas layar pada CMS).
    * `PIN Keamanan (Minimal 6 Digit)` (PIN untuk otorisasi lokal).
* **Optimalisasi Jalur Pengiriman Tangkapan Layar & Fastify Body Limit**:
  * Mengonfigurasi WebSocket `t === 'screenshot'` real-time di samping fallback REST `POST /api/v1/player/uploads`.
  * Memperbarui batas ukuran payload Fastify (`bodyLimit: 50MB`) pada server agar dapat menerima berkas base64 tangkapan layar beresolusi tinggi tanpa tertolak.
  * Menjamin rekoneksi WebSocket terus berjalan secara kontinu dengan backoff eksponensial (maksimal 10 detik), mencegah jeda offline berkepanjangan pada pemutar.

---

## Iterasi 15 — Perbaikan Web Crypto Non-Secure Context (generateKey) dengan Pure-JS ECDSA P-256 Fallback
* **Akar Masalah `Cannot read properties of undefined (reading 'generateKey')`**:
  * Kebijakan keamanan peramban modern (Chrome, Edge, Firefox) membatasi Web Crypto API (`window.crypto.subtle`) hanya pada *Secure Contexts* (yaitu `https://` atau `http://localhost`).
  * Ketika Web Player diakses melalui alamat IP jaringan lokal (seperti `http://192.168.103.173:5174/`), peramban mengklasifikasikan halaman sebagai konteks tidak aman (*insecure context*) sehingga `window.crypto.subtle` bernilai `undefined`. Akibatnya, pemanggilan `window.crypto.subtle.generateKey` melempar `TypeError` dan memblokir proses inisialisasi maupun pendaftaran layar.
* **Integrasi Mesin Kriptografi Universal Pure-JS (`@noble/curves/nist.js`)**:
  * Mengintegrasikan pustaka kriptografi pure JavaScript `@noble/curves` yang bebas dependensi biner (*zero-dependency*).
  * Memperbarui `WebKeyStoreAdapter` di `apps/web/src/adapters/web.ts`:
    * Mendeteksi keberadaan `window.crypto.subtle` secara dinamis.
    * Jika `subtle` tersedia (misal di `localhost` atau `https`), adaptor tetap memanfaatkan akselerasi perangkat keras WebCrypto bawaan peramban.
    * Jika `subtle` tidak tersedia (misal saat diakses melalui IP LAN, Smart TV browser, atau WebView), adaptor secara otomatis beralih ke mesin kriptografi pure-JS `@noble/curves` NIST P-256.
    * Penandatanganan pesan IEEE P1363 (64 byte) dan pembuatan pasangan kunci JWK (`x`, `y`, `d`) menghasilkan keluaran kriptografi yang 100% kompatibel dengan verifikasi kriptografi server.
  * Pasangan kunci tetap dipersistensikan secara aman ke `localStorage.device_key_pair_jwk`, menjamin identitas layar tidak berubah saat halaman dimuat ulang.

---

## Iterasi 29 — Integrasi Platform Native Kiosk Launcher pada Eksekusi `pnpm tauri dev`
* **Implementasi Peluncur Kiosk Native Multiplatform (`src-tauri/src/main.rs`)**:
  * Menambahkan fungsi `launch_platform_kiosk_browser(&url)` yang dieksekusi saat aplikasi Tauri berjalan.
  * Fungsi ini mendeteksi sistem operasi dan secara otomatis memprioritaskan peramban bawaan yang memiliki akselerasi grafis hardware dan audio policy paling stabil:
    * **Linux**: Menjalankan browser Chromium-based (`google-chrome`, `google-chrome-stable`, `chromium-browser`, `chromium`) dengan argumen `--kiosk --noerrdialogs --disable-infobars --no-first-run --autoplay-policy=no-user-gesture-required`, atau fallback ke `firefox --kiosk` dan `xdg-open`.
    * **Windows**: Menjalankan `msedge.exe` (Edge Kiosk) atau `chrome.exe` dengan flag `--kiosk --autoplay-policy=no-user-gesture-required`.
    * **macOS**: Menjalankan Google Chrome Kiosk atau fallback `open`.
  * Seluruh proses peluncuran berjalan secara paralel (asinkronus) di latar belakang dengan jeda buffer 1,5 detik untuk memastikan Vite dev server siap melayani di port 5174.
  * Hasil kompilasi `cargo check` berhasil 100% dan siap dioperasikan.

* **Penyusunan Dokumentasi Terpadu di Tiga Tingkat Repositori**:
  * **Root [`README.md`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/README.md)**:
    * Menyajikan arsitektur sistem menyeluruh, panduan instalasi dependensi menggunakan `npm install` dan `pnpm install`.
    * Panduan memulai dan mematikan layanan menggunakan `npm start` dan `npm run stop` untuk kedua aplikasi.
    * Spesifikasi persyaratan jaringan lengkap: topologi outbound-only, port 3000 (server) & port 5174 (node), dukungan HTTP Range Requests (status 206), WebSocket RFC 6455 subprotokol `signage.v1`, dan toleransi timeout proxy.
  * **Server [`signage-server/README.md`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-server/README.md)**:
    * Daftar dependensi pustaka Fastify, WebSocket, Zod, crypto, dan React CMS.
    * Langkah instalasi sistem dan dependensi untuk Linux (Ubuntu/Debian, Fedora/RHEL), Microsoft Windows, dan Apple macOS.
    * Cara menjalankan via `npm start`, mode dev CMS, serta cara mematikan via `npm run stop`, `pkill`, PowerShell, atau PM2.
  * **Node [`signage-node/README.md`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/README.md)**:
    * Rincian dependensi kriptografi universal `@noble/curves` dan `@noble/hashes` (bebas kendala non-secure context LAN), IndexedDB offline cache, dan Web Kiosk Player.
    * Panduan instalasi dan peluncuran Kiosk browser fullscreen (`--kiosk --autoplay-policy=no-user-gesture-required`) pada Ubuntu, Debian, Fedora, Raspberry Pi OS (Bookworm 64-bit), Windows 10/11/IoT, dan macOS.
    * Perintah `npm start` dan cara mematikan layanan via `npm run stop`, PowerShell, maupun tombol pintasan keyboard.

* **Penyebab Peringatan `10de:2191, driver (null)`**:
  * Laptop/komputer menggunakan arsitektur *Hybrid GPU*:
    * **AMD Radeon Vega Series** (PCI ID `1002:1636` / driver kernel `amdgpu` / Mesa radeonsi) sebagai GPU terintegrasi (iGPU) yang mengendalikan layar tampilan utama.
    * **NVIDIA GeForce GTX 1660 Ti Mobile** (PCI ID `10de:2191` / driver kernel `nvidia` proprietary) sebagai discrete GPU (dGPU).
  * Saat WebKit2GTK / Mesa menginisialisasi pustaka GLX/EGL, Mesa memindai seluruh *file descriptor* perangkat render (`/dev/dri/renderD128` dan `renderD129`).
  * Ketika Mesa DRI mencoba memeriksa node render milik kartu NVIDIA yang menggunakan driver biner proprietary (bukan driver open-source Nouveau/NVK), Mesa mencetak peringatan ke stderr: `pci id for fd ...: 10de:2191, driver (null)`.
* **Solusi yang Diterapkan**:
  * Pada [`apps/desktop/src-tauri/src/main.rs`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/apps/desktop/src-tauri/src/main.rs), menambahkan pemilihan perangkat adapter grafis yang aktif:
    ```rust
    if std::path::Path::new("/dev/dri/by-path/pci-0000:06:00.0-render").exists() {
        if env::var("DRI_PRIME").is_err() {
            env::set_var("DRI_PRIME", "pci-0000_06_00_0");
        }
    }
    ```
  * Menetapkan `DRI_PRIME` secara tepat ke adapter GPU AMD (`pci-0000:06:00.0`) mengarahkan loader Mesa untuk langsung mengaitkan pipeline rendering GL/EGL dengan driver `amdgpu` & `radeonsi` tanpa menginterogasi node NVIDIA proprietary yang tidak memiliki driver DRI Mesa, sehingga menghilangkan pesan warning tersebut dan memastikan performa komposit grafis tetap optimal.

* **Pemeriksaan Arsitektur Web Player, Protokol, dan Cache di Tauri Desktop**:
  * **Verifikasi GPU & Driver Akselerasi**: Berdasarkan audit `glxinfo`, sistem menggunakan GPU **AMD Radeon Graphics (Renoir / radeonsi)** dengan dukungan Mesa 26.0 Core Profile 4.6 yang aktif.
  * **Penyebab Gejala Video Patah-Patah**:
    1. Pada WebKit2GTK, elemen `<video>` yang tidak memiliki petunjuk compositing layer GPU akan di-blit kembali ke memori sistem (CPU framebuffer copy) sebelum ditampilkan ke layar, menimbulkan jeda mikro (*micro-stutters* / frame drops).
    2. Konfigurasi `LIBVA_DRIVER_NAME` belum diinisialisasi secara eksplisit ke driver grafis AMD (`radeonsi`), sehingga GStreamer sempat mencoba mencari driver generic sebelum beralih ke radeonsi.
    3. Mode force compositing WebKit belum aktif secara penuh di runtime desktop Linux.
* **Perbaikan Teknis yang Diimplementasikan**:
  * **Optimasi Layer GPU Compositing di CSS Renderer (`renderer.ts`)**:
    * Menambahkan properti CSS `transform: translateZ(0); will-change: transform; backface-visibility: hidden;` pada elemen `<video>`. Properti ini memaksa WebKit dan sistem windowing X11/Wayland membuat layer tekstur grafis perangkat keras terisolasi (hardware texture overlay), menghilangkan latensi blitting CPU.
  * **Inisialisasi Variabel Lingkungan VA-API & WebKit di Rust (`src-tauri/src/main.rs`)**:
    * Menetapkan `LIBVA_DRIVER_NAME=radeonsi` untuk GPU AMD Radeon.
    * Menetapkan `WEBKIT_FORCE_COMPOSITING_MODE=1` untuk memaksa akselerasi perangkat keras 2D dan 3D di seluruh viewport jendela kiosk.
  * **Verifikasi Mekanisme Cache & Storage Offline**:
    * Memastikan seluruh berkas video yang tersimpan di IndexedDB (`SignageAssetsDB`) dibaca langsung ke memori lokal via `Blob URL` (`URL.createObjectURL`), menjamin tidak ada latensi I/O jaringan atau bottleneck bandwidth server saat pemutaran berulang.

* **Akar Masalah `WebKit wasn't able to find a WebVTT encoder ... unless gst-plugins-bad is installed`**:
  * Engine WebKit2GTK menggunakan GStreamer untuk menangani seluruh *media pipeline* elemen `<video>` HTML5, termasuk decoding audio/video, perayapan durasi (*seeking*), dan parsing sinkronisasi teks/subtitle (WebVTT / cues).
  * Komponen encoder dan parser WebVTT serta codec kontainer MP4/WebM lanjutan pada GStreamer berada di dalam paket `gstreamer1.0-plugins-bad`.
  * Karena paket ini belum terpasang di sistem, WebKit mencetak peringatan ke konsol setiap kali elemen video diinisialisasi atau berganti item.
* **Solusi & Pemasangan**:
  * Memasang paket `gstreamer1.0-plugins-bad` bersamaan dengan `gstreamer1.0-vaapi` via `apt`:
    ```bash
    sudo apt update && sudo apt install -y gstreamer1.0-plugins-bad gstreamer1.0-vaapi
    ```
  * Memperbarui daftar dependensi prasyarat Linux pada [`signage-node/README.md`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/README.md#L180-L200) agar mencakup seluruh set plugin multimedia GStreamer lengkap (`base`, `good`, `bad`, `ugly`, `libav`, `gl`, dan `vaapi`).

* **Akar Masalah Lag Parah pada Pemutaran Video di `pnpm tauri dev`**:
  * Pada Linux, Tauri menggunakan engine peramban WebKit2GTK. Secara default pada lingkungan desktop tertentu (seperti X11 atau sesi hybrid GPU Intel/NVIDIA), WebKit2GTK dapat berjalan dalam mode *software rendering* (*software compositing fallback*).
  * Tanpa akselerasi grafis perangkat keras (OpenGL/EGL via Mesa dan GStreamer VA-API), proses *decoding* video H.264 beresolusi tinggi (1080p/4K) dan *frame blitting* ditanggung sepenuhnya oleh CPU melalui software decoder (libav/swscale), menyebabkan penggunaan CPU 100% dan *frame drop* / lag yang sangat parah.
* **Solusi Akselerasi Hardware WebKit2GTK & Konfigurasi Engine**:
  * **Inisialisasi Environment Variables di Rust (`src-tauri/src/main.rs`)**:
    * Menambahkan fungsi `configure_hardware_acceleration()` sebelum pembuatan jendela webview:
      * `WEBKIT_DISABLE_COMPOSITING_MODE=0`: Memaksa WebKit2GTK menggunakan akselerasi grafis *hardware compositing*.
      * `GST_GL_ENABLE=1`: Mengaktifkan akselerasi OpenGL/EGL pada pipeline multimedia GStreamer.
  * **Paket Tambahan Linux untuk Decoding Hardware (Opsional & Direkomendasikan)**:
    * `gstreamer1.0-vaapi`, `mesa-va-drivers`, dan `intel-media-va-driver` untuk decoding video langsung melalui chip GPU/VPU hardware.
* **Dukungan Cache & Pemutaran Offline-First dari Storage Lokal**:
  * `WebStorageAdapter` (`apps/web/src/adapters/web.ts`) menyimpan seluruh berkas video yang berhasil diunduh ke **IndexedDB (`SignageAssetsDB`)** dalam format `Blob`.
  * Saat pemutaran video berjalan, berkas diputar dari memori lokal / IndexedDB cache via `URL.createObjectURL(blob)`, bukan melakukan streaming berulang dari jaringan internet/server.
  * Jika server CMS mati atau koneksi terputus, video tetap berputar mulus tanpa jeda dari cache lokal.

* **Akar Masalah `error: OUT_DIR env var is not set, do you have a build script?`**:
  * Makro `tauri::generate_context!()` pada `src/main.rs` membaca berkas konfigurasi, manifest izin aplikasi, dan aset ikon yang di-generate pada saat proses build.
  * Makro tersebut bergantung pada environment variable `OUT_DIR` yang hanya disediakan oleh Cargo jika crate memiliki build script yang tereksekusi.
  * Sebelumnya, repositori `src-tauri` belum memiliki berkas `build.rs` dan deklarasi eksplisit `build = "build.rs"` pada `Cargo.toml`.
* **Solusi & Dependensi Terkait**:
  1. **Dependensi Kompilasi (`[build-dependencies]`)**:
     * `tauri-build = { version = "2.1", features = [] }` wajib ada di bagian `[build-dependencies]` berkas `Cargo.toml`.
  2. **Deklarasi `build = "build.rs"`**:
     * Menambahkan baris `build = "build.rs"` di bawah blok `[package]` pada [`apps/desktop/src-tauri/Cargo.toml`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/apps/desktop/src-tauri/Cargo.toml#L7).
  3. **Penyediaan `build.rs`**:
     * Membuat berkas [`apps/desktop/src-tauri/build.rs`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/apps/desktop/src-tauri/build.rs) yang memanggil `tauri_build::build()`.
  4. **Penyediaan Aset Ikon Aplikasi**:
     * Menyediakan berkas ikon standar (`icons/icon.png`, `128x128.png`, `32x32.png`, `icon.ico`, `icon.icns`) yang diakses oleh `tauri-build` saat menyusun paket aplikasi.
  * Hasil: Kompilasi `cargo check` dan proses build desktop shell berhasil 100% tanpa error (`Finished dev profile target(s)`).

* **Penyebab `Error Found version mismatched Tauri packages (tauri v2.0.0 : @tauri-apps/api v2.12.5)`**:
  * Di `apps/desktop/src-tauri/Cargo.toml`, dependensi Rust `tauri` awalnya disetel ke `version = "2.0.0"`. Sementara di `package.json`, `@tauri-apps/cli` dan `@tauri-apps/api` mengunduh rilis `2.12.x`.
  * Tauri v2 mewajibkan keselarasan versi mayor/minor antara crate Rust dan paket NPM.
  * Solusi: Memperbarui `Cargo.toml` agar mengizinkan versi kompatibel `tauri = { version = "2.1", features = [] }` dan `tauri-build = { version = "2.1", features = [] }`. Hasil kompilasi Rust sekarang secara otomatis selaras dengan `tauri v2.12.7` dan `tauri-cli 2.12.6`.
* **Penyebab `Warn Waiting for your frontend dev server to start on http://localhost:5173/...`**:
  * Konfigurasi awal `tauri.conf.json` menetapkan `devUrl: "http://localhost:5173"` tanpa mendeklarasikan `beforeDevCommand`. Akibatnya, Tauri CLI menunggu dev server eksternal yang belum dinyalakan secara manual.
  * Solusi:
    * Menambahkan `beforeDevCommand: "pnpm --filter @signage/web dev"`.
    * Menambahkan `beforeBuildCommand: "pnpm --filter @signage/web build"`.
    * Memperbarui `devUrl: "http://localhost:5174"` (port standar web player signage-node) dan `frontendDist: "../../web/dist"`.
    * Menyediakan skrip kompilasi `build.rs` (`tauri_build::build()`) dan ikon aplikasi standar (`src-tauri/icons/icon.png`) sehingga proses kompilasi native Tauri berjalan 100% tervalidasi.

* **Akar Masalah `failed to run command cargo metadata ... No such file or directory (os error 2)`**:
  * Perintah `pnpm tauri dev` mengeksekusi Tauri CLI v2 (`@tauri-apps/cli`).
  * Tauri CLI membutuhkan utilitas kompilasi `cargo` (Rust package manager) untuk membaca konfigurasi workspace `apps/desktop/src-tauri/Cargo.toml` dan mengompilasi biner desktop shell native.
  * Pada sistem pengujian, toolchain Rust (`cargo` dan `rustc`) belum terpasang atau belum diekspor ke variabel `$PATH` lingkungan shell, sehingga memunculkan galat `os error 2 (No such file or directory)`.
* **Dokumentasi Persyaratan Dependensi Berdasarkan Platform OS**:
  * **Rust Toolchain (Universal Semua OS)**:
    * Instalasi via Rustup: `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh`
    * Muat environment: `source "$HOME/.cargo/env"`
    * Verifikasi: `cargo --version` dan `rustc --version`
  * **Ubuntu Linux**:
    * Membutuhkan pustaka pengembangan WebKit2GTK, GTK3, AppIndicator, dan build-essential:
      ```bash
      sudo apt update && sudo apt install -y build-essential curl wget file libssl-dev libgtk-3-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
      ```
  * **Microsoft Windows**:
    * C++ Build Tools via Visual Studio Installer (workload *"Desktop development with C++"*).
    * WebView2 Runtime bawaan sistem.
    * Target toolchain: `rustup default stable-x86_64-pc-windows-msvc`.
  * **Apple macOS**:
    * Xcode Command Line Tools: `xcode-select --install`.
    * Target toolchain: `rustup default stable`.
* **Pencatatan Dokumentasi**:
  * Menambahkan sub-bagian lengkap pada [`signage-node/README.md`](file:///home/gdedharma/Documents/WebApp/DigitalSignage/signage-node/README.md#L163-L215) di bawah Bagian *C. Menjalankan & Menghentikan Shell Desktop Tauri*.

* **Penyebab Audio Mati Saat Media Pertama Kali Dijalankan**:
  * Sebelumnya, elemen video disetel dengan atribut `muted` di HTML template `renderer.ts` serta diatur `video.muted = true` pada awal pemutaran untuk menghindari penolakan browser.
* **Strategi Audio-First Autoplay**:
  * Menghapus atribut `muted` dari template elemen `<video>` di `packages/player-core/src/renderer.ts`.
  * Memperbarui `apps/web/src/main.ts`:
    * Setiap kali media video disiapkan, volume diatur (`video.volume = 0.8`) dan peramban secara langsung mencoba memutar dengan audio aktif (`video.muted = false; video.play()`).
    * **Jika peramban mengizinkan audio otomatis** (misalnya konfigurasi peramban signage, flag autoplay disetel allow, atau perangkat digital signage dedicated), audio langsung aktif sejak detik pertama tanpa perlu interaksi pengguna.
    * **Jika peramban menerapkan proteksi ketat (*strict autoplay policy*)**: kegagalan suara ditangkap secara *graceful* tanpa memutus penayangan video; video tetap diputar dan muncul lencana interaktif elegan di bagian bawah layar: `"🔊 Klik di mana saja untuk mengaktifkan audio layar"`.
    * Satu klik atau sentuhan di mana saja pada layar monitor akan seketika menyuarakan audio dan menyembunyikan lencana tersebut.

* **Standardisasi Kriptografi & Fallback Non-Secure Context**:
  * Pustaka `@noble/curves` (NIST P-256 ECDSA) dan `@noble/hashes` (PBKDF2-SHA256 & SHA-256) beroperasi 100% berbasis pure JavaScript tanpa dependensi biner/native. Hal ini menjamin pairing, penandatanganan REST header, verifikasi manifes, dan validasi hash berkas aset berjalan konsisten di Firefox (Gecko), Safari (WebKit), Chrome/Edge/Opera (Blink), serta WebView pada Smart TV.
* **Atribut Media Cross-Browser & Anti-Sleep (Wake Lock)**:
  * Menambahkan atribut standar video HTML5: `playsinline`, `webkit-playsinline`, `x5-playsinline`, `preload="auto"`, `disablepictureinpicture`, dan `controlslist="nodownload nofullscreen noremoteplayback"` pada `renderer.ts`.
  * Mengintegrasikan Screen Wake Lock API (`navigator.wakeLock.request('screen')`) dengan pemulihan otomatis saat tab menjadi aktif kembali (`visibilitychange`). Ini mencegah layar monitor signage masuk ke mode redup (*sleep/dim*) pada peramban Edge, Chrome, dan Opera.
* **Penanganan Event Interaksi Multi-Input**:
  * Mendukung event `click`, `keydown`, dan `touchstart` (untuk monitor touchscreen / tablet). Satu interaksi pengguna pada peramban apa pun akan seketika mengaktifkan audio playlist tanpa melanggar kebijakan autoplay masing-masing vendor browser.
* **Penyimpanan Aset Offline Berbasis IndexedDB + Blob URL**:
  * `WebStorageAdapter` menggunakan IndexedDB standar W3C yang didukung penuh di Firefox, Safari, Edge, Chrome, dan Opera, dengan fallback memori internal apabila IndexedDB dibatasi pada mode penyamaran (*private browsing*).

* **Akar Masalah `The play() request was interrupted because the media was removed from the document` & `Unmuting failed`**:
  1. Pada `packages/player-core/src/player.ts`, ketika manifes aktif diperbarui (`onManifestActivated`), callback `scheduler.setManifest(manifest)` memanggil `evaluate(true)` yang sudah memicu `onItemChange`. Namun, setelah itu kode secara redundan memanggil `this.onItemChangeHandler?.(currentItem, 0)` sekali lagi. Akibatnya, elemen video HTML yang baru saja dimasukkan ke dalam DOM dan sedang memulai pemutaran (`play()`) langsung ditimpa dan dihapus oleh panggilan render kedua, sehingga peramban melemparkan `AbortError: The play() request was interrupted because the media was removed from the document`.
  2. Kebijakan keamanan peramban (*Autoplay Policy*) secara ketat melarang pemutaran media bersuara (audio) secara otomatis sebelum pengguna melakukan interaksi (seperti klik layar, ketukan layar sentuh, atau tombol keyboard). Kode sebelumnya mencoba langsung mengubah `video.muted = false` segera setelah `play().then(...)`, yang otomatis memicu peringatan browser dan menjeda video.
* **Solusi Penanganan Siklus Hidup Media & Autoplay**:
  * **Pencegahan Redundant Render (`main.ts` & `player.ts`)**:
    * Menghapus pemanggilan duplikat `onItemChangeHandler` di `onManifestActivated` pada `player.ts`.
    * Di `main.ts`, melacak `currentRenderedItemId`. Jika ID item yang akan dirender sama persis dengan yang sedang aktif di layar, rendering diabaikan agar elemen video tidak dicabut dari DOM.
  * **Pelacakan Status Interaksi Pengguna (`hasUserInteracted`)**:
    * Menambahkan listener global untuk *event* `click`, `keydown`, dan `touchstart`.
    * Sebelum ada interaksi pengguna, video selalu diputar dalam mode `muted = true` (yang dijamin 100% diizinkan oleh kebijakan autoplay seluruh peramban modern).
    * Ketika pengguna berinteraksi (misalnya mengklik di mana saja pada layar monitor atau menekan tombol), sistem menandai `hasUserInteracted = true` dan mengaktifkan suara (*unmute*) secara mulus tanpa melanggar kebijakan peramban.
    * Mengisolasi penanganan error: `AbortError` diabaikan dengan aman saat elemen diganti secara wajar.

* **Akar Masalah `No crypto implementation available for SHA-256`**:
  * Pada `packages/protocol/src/crypto.ts`, fungsi `hashSha256Hex` dan `hashSha256HexAsync` sebelumnya hanya mengandalkan Node.js `node:crypto` atau WebCrypto `globalThis.crypto?.subtle?.digest`.
  * Ketika Web Player dijalankan di peramban pada alamat IP jaringan lokal (seperti `http://192.168.103.173:5174/`), peramban mengklasifikasikan halaman sebagai *non-secure context*. Pada konteks ini, `crypto.subtle` tidak disediakan oleh peramban.
  * Ketika proses sinkronisasi manifes mengunduh aset media dan memverifikasi integritas hash SHA-256 (`SyncEngine.downloadAsset` $\to$ `hashSha256HexAsync(buffer)`), fungsi melempar `Error: No crypto implementation available for SHA-256`, sehingga sinkronisasi dan penayangan playlist gagal.
* **Solusi Universal Pure-JS (`@noble/hashes/sha2.js`)**:
  * Menambahkan pustaka `@noble/hashes` pada `@signage/protocol` di kedua repositori (`signage-node` dan `signage-server`).
  * Memperbarui `hashSha256Hex` dan `hashSha256HexAsync` pada `packages/protocol/src/crypto.ts`:
    * Jika `crypto.createHash` (Node.js) atau `crypto.subtle.digest` (WebCrypto di localhost/HTTPS) tersedia, fungsi tetap menggunakan akselerasi tersebut.
    * Jika tidak tersedia (pada peramban via IP LAN atau perangkat TV berbasis HTTP), fungsi secara otomatis menggunakan `sha256` dari `@noble/hashes/sha2.js` dan `bytesToHex` dari `@noble/hashes/utils.js`.
  * Seluruh 17 uji kepatuhan kontrak dan integrasi `signage-node` serta seluruh 37 uji `signage-server` lulus dengan status hijau (100% passing).

* **Akar Masalah `TypeError: pbkdf2Sync is not a function`**:
  * Pada `packages/player-core/src/lock.ts`, fungsi penurunan kunci PIN (`derivePbkdf2Sha256`) sebelumnya memiliki fallback Node.js:
    ```ts
    const { pbkdf2Sync } = await import('node:crypto');
    const derived = pbkdf2Sync(pin, saltBytes, iterations, 32, 'sha256');
    ```
  * Ketika aplikasi dijalankan pada browser di lingkungan non-secure context (seperti akses melalui IP LAN `http://192.168.103.173:5174/`), `globalThis.crypto?.subtle` bernilai `undefined`.
  * Akibatnya, alur eksekusi masuk ke blok fallback yang mencoba mengimpor `node:crypto`. Di dalam peramban (bundler Vite), modul `node:crypto` di-stub menjadi objek kosong `{}` sehingga `pbkdf2Sync` bernilai `undefined`, yang menimbulkan galat `TypeError: pbkdf2Sync is not a function` saat tombol "Mulai Setup Layar" diklik.
* **Integrasi `@noble/hashes` untuk PBKDF2-SHA256**:
  * Memasang dependensi `@noble/hashes` pada paket `packages/player-core`.
  * Memperbarui `derivePbkdf2Sha256` di `lock.ts`:
    * Jika `crypto.subtle` tersedia dan sukses menjalankan `deriveBits`, digunakan akselerasi WebCrypto bawaan browser.
    * Jika `crypto.subtle` tidak tersedia (atau gagal karena konteks HTTP LAN), fallback secara otomatis beralih ke implementasi pure-JS `pbkdf2` dan `sha256` dari `@noble/hashes/pbkdf2.js` dan `@noble/hashes/sha2.js`.
  * Menguji keselarasan hasil turunan bit PBKDF2-SHA256 pada 600.000 iterasi dengan `dkLen: 32` antara `@noble/hashes` dan Node.js `node:crypto.pbkdf2Sync`, yang terbukti 100% identik secara byte-for-byte.
  * Seluruh 17 unit test pada `signage-node` (termasuk pembuatan dan validasi verifier PIN) lulus dengan status hijau.

