# Kontrak Protokol Server–Node (sumber tunggal kebenaran) — v1.2

Berkas ini IDENTIK di repo `signage-server` dan `signage-node` (`docs/PROTOCOL_CONTRACT.md`).
Turunan dari SDD Server bagian 3 dan 5, serta SDD Node bagian 4, 5, 10.6. Bila repo berbeda,
ubah di satu tempat lalu salin ke yang lain; uji kontrak (lihat TESTING.md) harus lulus di kedua sisi.
Ideal: paket `packages/protocol` (tipe TypeScript + JSON Schema) yang dipakai bersama.

> **Perubahan v1.2** (keamanan, §12 dan `SECURITY_PROTOCOL.md`): tanda tangan v2, nonce 10 menit, `serial` manifest, amplop perintah beraudiens, token ter-hash, verifikasi sidik jari pairing, batas ukuran/laju, TLS 1.3. Aditif dan bertahap (v1 diterima sampai tanggal penghentian).
>
> **Perubahan v1.1** (turunan SDD v2.1.0): §3 kode galat mesin-terbaca, §4 aturan koneksi tunggal dan validasi `hello`, §8 semantik `Range`, §10 perilaku node saat gagal autentikasi (normatif), §11 `GET /healthz` untuk bootstrap jam, §6 panjang kode pairing, tambahan `event.kind`. Perubahan bersifat aditif: klien lama tetap berjalan.

> Catatan: bagian bertanda *(penetapan implementasi)* melengkapi hal yang belum terinci di SDD (format tanda tangan P1363, string `platform` pada umpan pembaruan, skema `Authorization: Poll`, enum `state`, rincian `capabilities`). Jika SDD diperbarui, selaraskan SDD dan berkas ini bersamaan.

## 1. Transport
- Semua lalu lintas: HTTPS port 443, node selalu memulai koneksi (outbound-only). TLS 1.3 (min 1.2).
- Server memakai sertifikat CA internal dengan IP server sebagai SAN. Node memercayai HANYA rantai
  yang berakhir pada root CA dengan SHA-256 fingerprint = `ca_fingerprint` (bukan trust store OS).
- Urutan koneksi: WebSocket `/ws/player` (subprotokol `signage.v1`) → setelah 3 kegagalan beruntun SSE `/events`
  (+POST untuk arah node→server) → polling `GET /api/v1/player/manifest` tiap 30 detik. Coba WebSocket lagi tiap 5 menit.

## 2. Nilai bawaan bersama (jangan diubah sepihak)
| Parameter | Nilai |
|---|---|
| Heartbeat | 30 detik, jitter ±10%; diatur lewat `policy.heartbeat_s` / `welcome.heartbeat_s` |
| Offline oleh server | 90 detik tanpa heartbeat (3 interval) |
| Ping/pong WebSocket | 25 detik (bukan heartbeat) |
| `hello` valid | dalam 5 detik sejak koneksi dibuka, atau koneksi ditutup |
| Backoff sambung ulang | 1, 2, 4 … maks 60 detik, jitter 20% |
| Antrean event offline | 1000 entri, tertua dibuang lebih dulu |
| Toleransi jam permintaan | ±5 menit (`X-Ts`) |
| Unduhan paralel | 2 (`policy.download_parallel`) |
| Masa tenggang hapus aset | 24 jam |
| PIN keluar | min 6 digit; 5 salah → kunci 5 menit lalu backoff; PBKDF2-SHA256 600000 iterasi |
| Long-poll pairing | ±25 detik |

## 3. Autentikasi permintaan REST node (`/api/v1/player/*` kecuali register/pairing)
Header: `Authorization: Device <token>`, `X-Device-Id`, `X-Ts` (detik epoch, waktu TERKOREKSI server),
`X-Nonce` (acak, sekali pakai dalam jendela ±5 menit), `X-Sig`.
`X-Sig` = base64url( ECDSA-P256-SHA256 ( `METHOD\nPATH\nX-Ts\nX-Nonce\nhex(SHA-256(body))` ) ) — format tanda tangan IEEE-P1363 (r||s, 64 byte)
agar sama antara WebCrypto, Rust (`p256`), dan Kotlin. Isi kosong → SHA-256 string kosong.
Header respons REST selalu memuat `X-Server-Time` (epoch ms). Status: 401 tanda tangan/token salah, 409 nonce dipakai ulang,
429 + `Retry-After`, 426 versi player terlalu lama. POST status/event membawa `Idempotency-Key`.

**Badan galat autentikasi (v1.1, wajib).** Setiap 401/409 dari rute perangkat berbentuk
`{ "error": "<teks manusia>", "code": "<kode>", "server_time": <epoch ms> }`. Klien memutuskan berdasarkan `code`, bukan teks.

| Status | `code` | Arti | Node harus |
|---|---|---|---|
| 401 | `bad_request_auth` | header kurang/format salah | `transient` |
| 401 | `clock_skew` | selisih `X-Ts` > ±5 menit | koreksi jam dari `server_time`, ulangi **satu kali** |
| 401 | `device_not_found` | server tidak mengenal `device_id` | lihat §10 (D-1) |
| 401 | `device_revoked` | token dicabut | lihat §10 (D-2) |
| 401 | `invalid_token` | token tidak cocok | `transient`, lalu perlakukan seperti `device_not_found` bila berulang 3 kali |
| 401 | `bad_signature` | tanda tangan/kunci salah | `transient` (periksa jam dan kunci), jangan hapus identitas |
| 409 | `nonce_reused` | nonce terpakai | buat nonce baru, ulangi |
| 404 | `device_not_paired` | perangkat dikenal tetapi belum terikat ke layar (`/player/manifest`) | tetap memutar cache; coba lagi tiap 60 detik |

Klien lama yang hanya melihat `error` tetap kompatibel. Klien baru yang menerima 401 tanpa `code` memperlakukannya `transient`.

## 4. WebSocket
Amplop: `{ "v":1, "t":"<tipe>", "id":"<uuid>", "ts":<epoch ms>, "p":{...} }`; penerima membalas `ack` berisi id asal.
Pesan server yang mengubah perilaku layar membawa `sig` (ECDSA P-256 server, kunci yang sama dengan manifest, atas bentuk kanonik RFC 8785 tanpa `sig`).
Pesan pertama node WAJIB `hello`.
**Aturan koneksi (v1.1):** (a) satu koneksi aktif per `device_id`; `hello` baru menutup soket lama dengan kode 4000 `replaced`, dan penutupan soket lama TIDAK BOLEH menghapus pencatatan soket baru; (b) server memeriksa `pong` dan menutup soket yang tidak membalas dalam 2 interval ping (50 detik); (c) `hello.ts` divalidasi dalam toleransi ±5 menit dan `hello.nonce` dicatat anti-replay; (d) `welcome.heartbeat_s` = `policy.heartbeat_s` layar tersebut.

| Arah | Tipe | Payload `p` | Respons |
|---|---|---|---|
| N→S | `hello` | `device_id, ts, nonce, sig, player_version, platform, mode, capabilities` | `welcome` |
| S→N | `welcome` | `server_time, heartbeat_s, manifest_version` | – |
| N→S | `status` | `state(playing/locked/offline/emergency), now_playing, free_bytes, failed_assets[]` | `ack` |
| N→S | `heartbeat` | `state, manifest_version, app_version, now_playing, free_bytes, cpu, mem, error_count, mode, uptime_s` | `ack{server_time, manifest_version, cmd_pending}` |
| S→N | `manifest.changed` | `version` | node menarik manifest via REST |
| S→N | `cmd.reload`/`cmd.restart`/`cmd.screenshot`/`cmd.freeze`/`cmd.logs`/`cmd.check`/`cmd.rename`/`cmd.reset`/`cmd.migrate` | parameter + `sig` | `ack`, hasil via `event` atau `POST /player/uploads` |
| N→S | `event` | `kind, detail` | `ack` |
| S→N | `bye` | `reason(revoked/frozen/upgrade)` | node menindaklanjuti |

`event.kind`: `fullscreen_exit, pin_fail, asset_fail, crash, net_change, manifest_reject, entry_skipped, clock_skew, update_fail` dan (v1.1) `identity_unknown, identity_revoked, asset_corrupt, disk_low, watchdog_restart, update_rollback, render_error`.
`cmd.migrate` membawa `server_url` baru dan `ca_fingerprint` baru. `cmd.reset` menghapus data dan kembali ke Setup.
Node HANYA menjalankan perintah dengan `sig` valid.

## 5. `capabilities` (dilaporkan node saat register dan hello)
```json
{ "codecs": ["h264", "hevc"], "max_resolution": [3840, 2160], "audio_out": "hdmi|analog|none",
  "hls": true, "webrtc": false, "service_worker": false, "wake_lock": false,
  "mediacaps": {"h264_2160": "smooth", "hevc_2160": "smooth|unsupported"} }
```
Server memilih rendisi per layar: HEVC apa adanya hanya bila `hevc` didukung; selain itu rendisi H.264 (AAC stereo) sebagai dasar.

## 6. Pairing
1. `POST /api/v1/player/register` {node_name, pin_verifier, public_key(JWK ECDSA P-256), platform, mode, version, capabilities} → 201 {device_id, pairing_code, qr_token, poll_token, expires_in}.
2. `GET /api/v1/player/pairing/{device_id}` (long-poll ±25 s, header `Authorization: Poll <poll_token>`) → menunggu atau {device_token, server_signing_keys[]}.
3. Admin: `POST /api/v1/screens/{id}/pair` {code} (atau `/pair?t=<qr_token>`).
4. Node menyimpan token + kunci publik server, terikat ke origin server.
Kode pairing: **8 karakter** dari alfabet tanpa karakter ambigu (`ABCDEFGHJKMNPQRSTUVWXYZ23456789`), tidak peka huruf, sekali pakai, kedaluwarsa 10 menit, dibatasi laju per IP (maks 10 percobaan/menit).

## 7. Manifest (`GET /api/v1/player/manifest`, ETag/If-None-Match → 304)
Satu JSON per layar, ditandatangani ES256 atas bentuk kanonik RFC 8785 tanpa `sig`.
```json
{ "version": "<hash isi>",
  "screen": {"name":"", "orientation":"landscape", "timezone":"Asia/Jakarta"},
  "root": "<item id>", "items": { "<id>": { "type":"image|video|animation|web|youtube|hls|widget|doc|playlist",
      "priority":0, "schedule":{"rrule":"", "start":"", "end":""}, "target":{}, "children":[] } },
  "assets": { "<id>": {"url":"/api/v1/player/assets/<id>", "size":0, "sha256":"", "mime":""} },
  "pin_verifier": {"alg":"pbkdf2-sha256","iter":600000,"salt":"<b64url>","hash":"<b64url>"},
  "policy": {"domain_allowlist":[], "heartbeat_s":30, "download_parallel":2, "download_window":null,
             "volume":0, "free_space_min":"10%|5GB"},
  "keys": [{"kid":"", "jwk":{}}],
  "sig": {"kid":"", "alg":"ES256", "value":"<b64url>"} }
```
Waktu server TIDAK ada di manifest (ambil dari `X-Server-Time`/`welcome`/ack heartbeat). Jadwal berulang diselesaikan di node (`packages/engine`).
Aktivasi atomik: ganti manifest aktif hanya setelah semua aset lengkap dan lolos SHA-256. Tanda tangan salah → tolak, catat `manifest_reject`, pakai manifest lama.
Rotasi kunci: kunci baru diumumkan di `keys` pada manifest yang masih ditandatangani kunci lama.

## 8. Aset
`GET /api/v1/player/assets/{id}` dengan header autentikasi §3; dukung `Range` dan `ETag`; integritas SHA-256 dari manifest.
Semantik `Range` (v1.1): `bytes=a-b`, `bytes=a-`, `bytes=-n` didukung; `b` yang melebihi ukuran dipotong ke `size-1`; 416 hanya bila `a >= size` atau `a > b`; respons 206 memuat `Content-Range`, `Content-Length`, `Accept-Ranges: bytes`, `ETag`. Node mengunduh dengan potongan ≤ 8 MiB dan dapat melanjutkan dari offset terakhir.

## 9. Umpan pembaruan aplikasi
`GET /updates/{platform}/latest` (platform: `windows-x86_64`, `linux-x86_64`, `darwin-aarch64`, `darwin-x86_64`, `android`).
Respons JSON kompatibel plugin updater Tauri: `{ "version":"", "notes":"", "pub_date":"", "url":"", "signature":"<minisign>" }`.
Ditandatangani kunci rilis TERPISAH dari kunci manifest.

## 10. Perilaku Node saat Gagal Autentikasi (normatif, v1.1)
1. **Identitas (`device_id`, token, pasangan kunci) tidak pernah dihapus otomatis.** Penghapusan hanya karena `cmd.reset` bertanda tangan, tindakan operator di layar Setup, atau pair ulang yang berhasil.
2. `clock_skew` → set offset dari `server_time`, ulangi satu kali; bila tetap gagal → `transient`.
3. `device_not_found` (D-1) → tetap memutar manifest aktif dari cache; tampilkan lencana "Server tidak mengenal perangkat ini"; coba ulang tiap 60 detik selama 24 jam; catat event `identity_unknown` (sekali); operator dapat memicu pair ulang.
4. `device_revoked` atau `bye{revoked}` (D-2) → hentikan tayangan, tampilkan layar netral berlogo; simpan identitas; catat `identity_revoked`.
5. `transient` → backoff 1,2,4…60 detik jitter 20%, tayangan tidak terganggu.
6. Sebelum permintaan bertanda tangan pertama sesudah boot, node mengambil `GET /healthz` (§11) untuk offset jam awal, dan menyimpan `clock_anchor`; jam efektif = `max(jam sistem + offset, anchor)` agar jam mundur (RTC reset) tidak memundurkan jadwal.

## 11. Endpoint Tanpa Autentikasi untuk Bootstrap Jam
`GET /healthz` → `200 {"status":"pass","timestamp":<epoch ms>,"uptime_s":n,"database":"connected|down"}`; `503` bila basis data tidak tersedia. Header `X-Server-Time` disertakan. Tidak membuka data layar. (`/metrics` memerlukan autentikasi admin atau akses jaringan internal.)

## 12. Keamanan Protokol (v1.2) — ringkasan normatif
Rincian dan alasan: `SECURITY_PROTOCOL.md` (identik di kedua repo). Perubahan v1.2 terhadap §3, §4, §7:
| Area | Perubahan | ID |
|---|---|---|
| Tanda tangan REST | `X-Sig-Ver: 2`; string `SIGv2\nMETHOD\nPATH?QUERY\nDEVICE_ID\nTS\nNONCE\nhex(SHA-256(byte-mentah-badan))`; v1 diterima sampai tanggal penghentian | SC-04 |
| Nonce | Disimpan 2 × toleransi (10 menit); tahan restart | SC-05 |
| WS | `hello` memvalidasi `ts`+nonce; `session_id` di `welcome`; `seq` monoton node→server; `maxPayload` 1 MiB; tolak `Origin` peramban | SC-06 |
| Manifest | Tambah `screen_id`, `serial` (monoton), `issued_at`; node menolak `serial` lebih kecil | SC-07 |
| Perintah | Amplop bertanda tangan `{cmd, params, command_id, device_id, issued_at, expires_at}`; node menolak audiens salah, kedaluwarsa, `command_id` ganda (dipersist) | SC-08 |
| Token | Disimpan sebagai hash; rotasi 90 hari lewat `cmd.token.rotate` | SC-15 |
| Pairing | Verifikasi sidik jari kunci publik (4 karakter base32) di layar dan CMS | SC-17 |
| Batas | Badan REST ≤ 256 KiB; screenshot ≤ 2 MiB; `event.detail` ≤ 4 KiB; laju per perangkat/IP | SC-09 |
| TLS | TLS 1.3 untuk jalur node; verifikasi SAN + pin root CA | SC-01..03 |
| Event keamanan baru | `auth_fail, replay_detected, bad_signature, rate_limited, cmd_rejected, ws_oversize` (server) | SC-21 |
`/healthz` dan `welcome` mengumumkan `sig_ver` yang didukung (mis. `[1,2]`).
