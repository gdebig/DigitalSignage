# SECURITY_PROTOCOL — Keamanan Komunikasi Server ↔ Node (v1.0)

Berkas ini **identik** di repo `signage-server` dan `signage-node`. Normatif; melengkapi `PROTOCOL_CONTRACT.md` (v1.2). Kata **WAJIB/DILARANG** bersifat mutlak. Setiap persyaratan punya ID (`SC-nn`) yang dirujuk di `IMPLEMENTATION_PLAN.md` dan uji `SEC-Txx` di `SECURITY.md` kedua repo.

## 1. Model ancaman komunikasi
**Aset:** kunci penandatangan server (manifest/perintah), kunci perangkat, token perangkat, konten, jaminan bahwa layar hanya menjalankan perintah/konten sah.
**Penyerang:** (A1) perangkat sembarang di LAN (sniff, MITM, ARP spoof); (A2) perangkat nakal/dikloning; (A3) orang dalam dengan akun CMS rendah; (A4) pencuri node fisik; (A5) server palsu (DNS/IP spoof); (A6) penyerang yang memutar ulang pesan lama.
**Batas kepercayaan:** node ↔ server melewati LAN yang **tidak dipercaya**; TLS adalah lapisan 1, tanda tangan aplikasi adalah lapisan 2. Kegagalan salah satunya tidak boleh cukup untuk mengendalikan layar.

| Ancaman (STRIDE) | Pengendali utama |
|---|---|
| Spoofing server (A5) | Pin root CA + verifikasi SAN IP (SC-02); manifest/perintah bertanda tangan (SC-07, SC-08) |
| Spoofing perangkat (A2) | Tanda tangan permintaan per perangkat + token (SC-04); pairing dengan verifikasi sidik jari (SC-17) |
| Tampering | TLS 1.3; tanda tangan atas isi lengkap (SC-04); hash aset (SC-13) |
| Replay (A6) | Nonce TTL 2× toleransi (SC-05); `command_id`+`expires_at`+audiens (SC-08); `serial` manifest (SC-07) |
| Repudiation | Audit tahan-ubah (SV-20) |
| Information disclosure | TLS; tanpa rahasia di log; galat seragam (SC-11) |
| DoS | Batas ukuran/laju (SC-09); backoff+jitter node |
| Elevation | RBAC; perintah hanya dari server bertanda tangan; node tidak punya listener LAN |

## 2. Persyaratan

### 2.1 Kanal
- **SC-01 TLS 1.3 saja** untuk `/api/v1/player/*`, `/ws/player`, `/events`, `/updates/*` (Caddy: `protocols tls1.3`; CMS admin boleh TLS 1.2+). Cipher default TLS 1.3. HSTS 1 tahun.
- **SC-02 Identitas server.** Sertifikat daun ECDSA P-256, masa berlaku ≤ 398 hari, SAN memuat IP (dan nama `.local`/DNS bila ada). Node memverifikasi: rantai berakhir pada root CA ber-SHA-256 = `ca_fingerprint` **dan** SAN cocok dengan host yang dituju; trust store OS **tidak** dipakai. `ca_fingerprint` wajib ada saat provisioning (TOFU dilarang).
- **SC-03 Tanpa teks-biasa.** Node DILARANG menerima `server_url` `http://` kecuali loopback atau flag pengembangan eksplisit `SIGNAGE_ALLOW_INSECURE=1` (ditolak di produksi). Port 80 hanya mengalihkan untuk peramban admin.
- **SC-14 Segmentasi.** Node berada di VLAN khusus signage; aturan firewall: node → server `443/tcp` (+ NTP `123/udp` ke server); node ↔ node DILARANG; node → internet DILARANG kecuali profil konten web (lihat `signage-node/docs/SECURITY.md` ND-12). Server menerima `443` hanya dari VLAN signage dan subnet admin.

### 2.2 Autentikasi permintaan REST (lapisan aplikasi)
- **SC-04 Tanda tangan v2** (`X-Sig-Ver: 2`). String yang ditandatangani:
  ```
  SIGv2\n<METHOD>\n<PATH>?<QUERY-terurut>\n<X-Device-Id>\n<X-Ts>\n<X-Nonce>\n<hex(SHA-256(byte-mentah-badan))>
  ```
  ECDSA P-256/SHA-256, IEEE P1363, base64url. **Wajib** memakai **byte mentah badan** (bukan `JSON.stringify` ulang), menyertakan query dan `X-Device-Id`. Kompatibilitas: server menerima v1 hanya sampai tanggal penghentian yang ditetapkan di `DECISIONS.md`; server mengumumkan `sig_ver` di `/healthz` dan `welcome`; node memakai v2 bila diumumkan.
- **SC-05 Anti-replay.** `X-Nonce` ≥ 128 bit acak; server menyimpan nonce selama **2 × toleransi (10 menit)** (jendela `ts` ±5 menit membuat TTL 5 menit tidak cukup), per `device_id`, di penyimpanan yang tahan restart server (PG) atau, pada mode JSON, dalam memori **disertai penolakan semua permintaan dengan `ts` lebih lama dari waktu mulai server − toleransi** setelah restart (menutup celah memori kosong). Urutan pemeriksaan: header → skew → perangkat → cabut → token (waktu-konstan) → nonce → tanda tangan.
- **SC-12 Jam.** Toleransi ±300 dtk; selisih lebih besar → `401 clock_skew` + `server_time` (kontrak §3); server mencatat event keamanan `clock_skew` dengan laju terbatas.

### 2.3 Realtime
- **SC-06 WebSocket.** Subprotokol `signage.v1`; `hello` WAJIB dalam 5 dtk, ditandatangani (`device_id\nts\nnonce`), **`ts` dan nonce divalidasi** (SC-05); server menjawab `welcome` memuat `session_id` acak. Satu koneksi aktif per perangkat. Pesan node→server memuat `seq` monoton per sesi; `seq` mundur/duplikat → pesan dibuang dan dicatat. Origin: koneksi dari peramban (header `Origin` ada) DITOLAK pada `/ws/player`. `maxPayload` = 1 MiB.
- **SC-18 Negosiasi versi.** Hanya `signage.v1`; subprotokol lain → tolak. Tanpa negosiasi algoritma (SC-16).

### 2.4 Pesan server yang berdampak (manifest dan perintah)
- **SC-07 Manifest.** Memuat `screen_id`, `serial` (bilangan bulat monoton per layar, naik setiap publikasi), `issued_at`, `version` (hash). Node WAJIB menolak manifest dengan `serial` < `serial` aktif (cegah *rollback* ke manifest lama yang sah) kecuali ada `rollback_to` yang ditandatangani. Node WAJIB menolak manifest dengan `screen_id` bukan miliknya. Tanda tangan ES256 atas JSON kanonik RFC 8785 tanpa `sig`.
- **SC-08 Perintah.** Amplop yang ditandatangani: `{cmd, params, command_id(UUID), device_id, issued_at, expires_at}`. Node WAJIB menolak bila: tanda tangan salah; `device_id` ≠ miliknya (audiens); `expires_at` lewat (maks 24 jam untuk antrean offline, 2 menit untuk perintah langsung); `command_id` sudah pernah dieksekusi (daftar 1000 terakhir **dipersist**). `cmd.reset`, `cmd.migrate`, `cmd.reboot`, `cmd.update` mensyaratkan **dua** hal tambahan: dikirim hanya oleh peran Admin dan dicatat audit dengan `actor`. Hasil dikembalikan dengan `command_id`.
- **SC-16 Kriptografi tetap.** Tanda tangan: ES256 (P-256, SHA-256). Hash: SHA-256. KDF PIN: PBKDF2-SHA256 600k. Dilarang SHA-1/MD5 (kecuali HMAC-SHA1 TOTP sesuai RFC 6238), RSA < 3072, mode CBC tanpa AEAD. Tidak ada negosiasi algoritma.

### 2.5 Aset dan unggahan dari node
- **SC-13 Aset.** Hanya lewat REST terautentikasi; header `X-Content-Type-Options: nosniff`, `Content-Type` dari basis data (bukan dari klien); node memverifikasi SHA-256 dan ukuran sebelum aktivasi.
- **SC-09 Batas.** Badan REST rute node ≤ 256 KiB; `/player/uploads` (screenshot) ≤ 2 MiB, hanya `image/jpeg|png`; `event.detail` ≤ 4 KiB; WS ≤ 1 MiB/pesan; laju: REST 120/menit/perangkat, WS 20 pesan/dtk, `hello` gagal 10/menit/IP, `register` 5/menit/IP, `pairing` poll 6/menit/perangkat. Melebihi → `429` + `Retry-After`, dicatat. Node menghormati `Retry-After`.
- **SC-10 Validasi masukan.** Semua rute node dan pesan WS divalidasi skema `zod` **ketat** (properti tak dikenal ditolak, kedalaman JSON ≤ 8, panjang string dibatasi). Gagal → `400` tanpa membocorkan rincian internal.
- **SC-11 Galat seragam.** Badan galat `{error, code, server_time}` tanpa jejak tumpukan, tanpa membedakan "pengguna tidak ada" vs "sandi salah" untuk API admin.

### 2.6 Identitas, pairing, siklus hidup kunci
- **SC-17 Pairing.** Kode 8 karakter alfabet tanpa ambigu (≥ 40 bit), berlaku 10 menit, sekali pakai, `randomInt` kriptografis, dibatasi laju per IP. **Verifikasi sidik jari:** layar node dan CMS sama-sama menampilkan 4 karakter pertama (grup `XXXX`) dari `base32(SHA-256(public_key_jwk_kanonik))`; admin WAJIB mencocokkan sebelum menekan "Pasangkan" (mencegah pembajakan pairing oleh perangkat lain yang mengetahui kode). Pairing hanya oleh Admin/Kontributor berizin; tercatat audit.
- **SC-15 Token perangkat.** Dihasilkan 256 bit; server menyimpan **hash** SHA-256, bukan plaintext; dibandingkan waktu-konstan. Rotasi otomatis tiap 90 hari lewat `cmd.token.rotate` (token baru dikirim melalui kanal terotentikasi, node mengonfirmasi dengan token baru; token lama berlaku 10 menit). Pencabutan: `revoked_at` ditegakkan pada setiap permintaan dan **menutup WS seketika** dengan `bye{revoked}`.
- **SC-19 Kunci penandatangan server.** ES256, `kid`, disimpan terenkripsi (AES-256-GCM, kunci pembungkus dari berkas rahasia `0400`), rotasi ≤ 12 bulan dengan tumpang-tindih ≥ 30 hari: kunci baru diumumkan di `manifest.keys` yang masih ditandatangani kunci lama; node mem-pin kunci dari pairing dan hanya menambah kunci lewat rantai itu. **Kunci rilis pembaruan terpisah** dan disimpan **luring** (tidak ada di server); server hanya menyajikan artefak + tanda tangan minisign yang sudah jadi.
- **SC-20 Kompromi.** Prosedur tertulis di `SECURITY.md` server (§9): kompromi kunci penandatangan → terbitkan kunci baru + `cmd.migrate`/pair ulang; kompromi token → cabut perangkat; kompromi CA → penggantian `ca_fingerprint` lewat `cmd.migrate` bertanda tangan kunci server yang masih tepercaya, atau provisioning ulang fisik.

### 2.7 Pemantauan keamanan komunikasi
- **SC-21 Event keamanan** (server mencatat, dengan laju terbatas dan tanpa rahasia): `auth_fail{code}`, `replay_detected`, `bad_signature`, `clock_skew`, `rate_limited`, `pairing_attempt`, `device_revoked_use`, `cmd_rejected`, `manifest_rejected`, `ws_oversize`. Ambang peringatan: ≥ 20 `auth_fail`/menit dari satu IP atau satu perangkat; `replay_detected` ≥ 1; `bad_signature` ≥ 5/menit.

## 3. Matriks kepatuhan (status kode 2026-12-01)
| ID | Status | Catatan |
|---|---|---|
| SC-01/02/03 | ◐ | Caddy `tls internal` ada; TLS 1.3-only, SAN/pin di node belum (node memanggil server langsung dari halaman) |
| SC-04 | ❌ | Server: `JSON.stringify(req.body)`, query tidak ikut ditandatangani |
| SC-05 | ◐ | Nonce ada; TTL 5 menit (kurang), memori saja |
| SC-06 | ◐ | `hello` tanpa validasi `ts`/nonce; tanpa `seq`; tanpa `maxPayload` eksplisit |
| SC-07 | ❌ | Tidak ada `serial`/`screen_id`/`issued_at` |
| SC-08 | ❌ | Perintah bertanda tangan tanpa audiens/kedaluwarsa/`command_id`; antrean tanpa batas umur |
| SC-09/10 | ❌ | `bodyLimit` 50 MB global; tanpa batas laju; validasi `zod` hanya di `register` |
| SC-13 | ◐ | Hash di manifest ada; `nosniff` tidak ada |
| SC-15 | ❌ | `raw_token` plaintext |
| SC-17 | ❌ | Kode 6 hex tanpa rate limit/verifikasi sidik jari |
| SC-19 | ◐ | `signing-key.json` `0600` ada; tidak terenkripsi; `RELEASE_SIGNING_KEY` tidak dipakai; umpan update memakai tanda tangan tiruan |
