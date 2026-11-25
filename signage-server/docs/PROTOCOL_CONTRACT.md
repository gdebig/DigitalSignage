# Kontrak Protokol Server–Node (sumber tunggal kebenaran)

Berkas ini IDENTIK di repo `signage-server` dan `signage-node` (`docs/PROTOCOL_CONTRACT.md`).
Turunan dari SDD Server bagian 3 dan 5, serta SDD Node bagian 4, 5, 10.6. Bila repo berbeda,
ubah di satu tempat lalu salin ke yang lain; uji kontrak (lihat TESTING.md) harus lulus di kedua sisi.
Ideal: paket `packages/protocol` (tipe TypeScript + JSON Schema) yang dipakai bersama.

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

## 4. WebSocket
Amplop: `{ "v":1, "t":"<tipe>", "id":"<uuid>", "ts":<epoch ms>, "p":{...} }`; penerima membalas `ack` berisi id asal.
Pesan server yang mengubah perilaku layar membawa `sig` (ECDSA P-256 server, kunci yang sama dengan manifest, atas bentuk kanonik RFC 8785 tanpa `sig`).
Pesan pertama node WAJIB `hello`.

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

`event.kind`: `fullscreen_exit, pin_fail, asset_fail, crash, net_change, manifest_reject, entry_skipped, clock_skew, update_fail`.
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
Kode pairing pendek, tidak peka huruf, sekali pakai, kedaluwarsa menit, dibatasi per IP.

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

## 9. Umpan pembaruan aplikasi
`GET /updates/{platform}/latest` (platform: `windows-x86_64`, `linux-x86_64`, `darwin-aarch64`, `darwin-x86_64`, `android`).
Respons JSON kompatibel plugin updater Tauri: `{ "version":"", "notes":"", "pub_date":"", "url":"", "signature":"<minisign>" }`.
Ditandatangani kunci rilis TERPISAH dari kunci manifest.
