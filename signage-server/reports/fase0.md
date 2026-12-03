# Laporan Verifikasi Gerbang Fase 0 — `signage-server`

- **Tanggal verifikasi:** 2026-12-03
- **Lingkungan:**
  - **OS:** Linux `7.0.0-44-generic` (`x86_64`)
  - **Node.js:** `v22.22.1`
  - **pnpm:** `12.23.0`
  - **Mode repositori:** JSON atomik + `.bak` (mode PostgreSQL dijadwalkan pada Fase 1 `S1-1`..`S1-4`)
- **Cakupan:** Fase 0 — Hotfix Ketahanan (`S0-1` s.d. `S0-8`)
- **Referensi:** `docs/IMPLEMENTATION_PLAN.md`, `docs/PROTOCOL_CONTRACT.md` (v1.2), `docs/TESTING.md`, `docs/PRD.md`, `docs/DECISIONS.md`
- **Status Gerbang Fase 0 (`signage-server`):** **LULUS** — `KS-1` (mode JSON), `KS-2`, `KS-3`, `KS-5`, `KS-7` seluruhnya hijau; `build`, `lint`, `typecheck`, `test`, `test:contract`, `test:security`, dan `test:fault` lulus.

---

## 1. Ringkasan Tugas Fase 0 (`S0-1` s.d. `S0-8`)

| Tugas | Cakupan Utama | Commit | Status |
|---|---|---|---|
| **S0-1** Kontrak galat autentikasi & fixture | `AuthErrorCode` (8 kode §3), `AuthErrorBody`, `HealthzResponse`, `EventKind` v1.1 + fixture JSON identik di `signage-server` & `signage-node` | `6a41c2a` | **LULUS** (`test:contract` 11/11 di kedua repo) |
| **S0-2** `db.json` atomik | Debounce 500 ms + `db.json.<pid>.tmp` → `fsync` → `.bak` → `rename` → `fsync` dir (`0600`), fail-closed `loadFromDisk()`, screenshot eksternal, `flush()` pada shutdown | `1dea0fa` | **LULUS** (`database.test.ts` 4/4) |
| **S0-3** Satu penulis state | `worker.ts` diubah menjadi file-only (`runFileMaintenance()`), pembersihan nonce dipindah ke `app.ts` | `5a30a08` | **LULUS** (`worker.test.ts` 3/3) |
| **S0-4** Perbaikan WebSocket | `hello` menutup soket lama `4000 replaced`, guard `close` (`clients.get(id)?.ws === ws`), pelacakan `pong` ≤ 50 dtk, `deliverPendingCommands(ws)` | `db48788` | **LULUS** (`realtime.test.ts` 5/5) |
| **S0-5** Kode galat autentikasi & validasi `hello` | `deny(status, code, error)` → `{error, code, server_time}` (§3), `404 device_not_paired` di `/player/manifest`, validasi `hello.ts` (±5m) & anti-replay `hello.nonce`, `welcome.heartbeat_s` dari `screen.policy.heartbeat_s` | `ca3cfb8` | **LULUS** (`auth-errors-hello.test.ts` 11/11) |
| **S0-6** `Range` benar & unggahan atomik | `parseByteRange()` (`a-b`, `a-`, `-n`, klem `end`, `416` badan kosong), unggahan streaming 100 MB (RSS < 50 MB), hapus `writeFileSync` | `f78ec35` | **LULUS** (`media-range-upload.test.ts` 18/18) |
| **S0-7** `/healthz` & `/metrics` | `Database.isHealthy()`, `/healthz` `503` saat DB tidak sehat + header `X-Server-Time` (tetap minimal `{status, timestamp, database}` sesuai SV-17/Q-16), proteksi admin `/metrics` & `Caddyfile` | `50fd87c` | **LULUS** (`ops-healthz.test.ts` 5/5) |
| **S0-8** Uji injeksi galat server | Suite `tools/fault/fault.test.ts` + `tools/fault/flush-victim.mjs` (`pnpm test:fault`) & laporan `reports/fase0.md` | *(commit ini)* | **LULUS** (`test:fault` 5/5) |

---

## 2. Daftar Uji Khusus Fase 0 & Bukti (`TESTING.md` §3)

| ID | Skenario | Berkas Uji | Hasil | Bukti |
|---|---|---|---|---|
| **T-10 / KS-1** | `kill -9` (`SIGKILL`) saat `flush` | `tools/fault/fault.test.ts` (1), `apps/server/test/database.test.ts` | **LULUS** | 3 siklus berturut-turut `SIGKILL` ke proses `flush-victim.mjs` saat badai flush (553 ms); setiap boot ulang berhasil memuat `db.json`/`.bak` valid tanpa kehilangan `dev-kill9-committed` |
| **T-19 / KS-1** | `db.json` terpotong/rusak & keduanya rusak | `tools/fault/fault.test.ts` (2), `apps/server/test/database.test.ts` | **LULUS** | Proses nyata `dist/index.js` pulih dari `.bak` saat `db.json` terpotong (`GET /healthz` 200, perangkat utuh); saat `db.json` & `.bak` keduanya rusak, proses menolak start (exit code ≠ 0, pesan jelas di stderr) |
| **T-31** | `app` + `worker` berjalan paralel saat pairing | `apps/server/test/worker.test.ts` | **LULUS** | Proses nyata `app` + child `dist/worker.js` serentak: data pairing baru tidak pernah tertimpa; verifikasi statis 0 referensi `Database` di `worker.ts` |
| **T-22 / KS-2** | Dua soket tumpang-tindih (soket B dibuka sebelum A ditutup) | `apps/server/test/realtime.test.ts`, `tools/fault/fault.test.ts` (3) | **LULUS** | Soket A ditutup server dengan `4000 replaced`; penutupan A tidak menghapus B; `manifest.changed`, perintah langsung, dan perintah tertunda tiba di B |
| **T-32** | Soket senyap tanpa `pong` | `apps/server/test/realtime.test.ts` | **LULUS** | Soket tanpa balasan `pong` diterminasi tepat pada batas ≤ 50 dtk (`2 × WS_PING_INTERVAL_SECONDS`), sementara soket yang membalas `pong` tetap hidup melampaui 50 dtk |
| **T-33 / KS-3** | Semua kode galat autentikasi §3 | `apps/server/test/auth-errors-hello.test.ts`, `packages/protocol/test/contract.test.ts` | **LULUS** | Seluruh 8 kode (`bad_request_auth`, `clock_skew`, `device_not_found`, `device_revoked`, `invalid_token`, `bad_signature`, `nonce_reused`, `device_not_paired`) lulus validasi `authErrorBodySchema` + `X-Server-Time` + kompatibilitas bidang `error` |
| **T-34** | Validasi `hello.ts` & anti-replay `hello.nonce` | `apps/server/test/auth-errors-hello.test.ts` | **LULUS** | `hello.ts` di luar ±5 menit (detik & ms) ditolak (`1008`); replay `hello.nonce` ditolak (`1008`); `welcome.heartbeat_s` mengikuti `screen.policy.heartbeat_s` |
| **T-35 / KS-5** | Tabel uji `Range` (≥ 10 kasus) | `apps/server/test/media-range-upload.test.ts` | **LULUS** | 15 kasus Range pada berkas 1000 B (termasuk `bytes=0-`, `bytes=-500`, `bytes=900-9999`, `bytes=1000-`, `bytes=500-200`, `bytes=-0`) lulus dengan header `Content-Range`/`Content-Length`/`Accept-Ranges`/`ETag` konsisten dan badan kosong pada `416` |
| **T-36** | Unggah streaming 100 MB & putus tengah jalan | `apps/server/test/media-range-upload.test.ts`, `tools/fault/fault.test.ts` (5b) | **LULUS** | Unggahan streaming 100 MB selesai dalam 321 ms dengan kenaikan RSS < 50 MB; pemutusan tengah unggahan (unit & TCP HTTP multipart nyata) meninggalkan 0 berkas hash parsial dan 0 berkas `.part` |
| **T-37 / KS-7** | `/healthz` saat repository mati & bootstrap jam | `apps/server/test/ops-healthz.test.ts` | **LULUS** | `db.close()` & kegagalan baca DB menghasilkan `503` `{status:'fail', database:'down'}` + `X-Server-Time`; simulasi node jam `+1 jam` berhasil bootstrap offset dari `/healthz` lalu lolos REST bertanda tangan |
| **T-07** | 50 klien serentak (WS + heartbeat + REST manifest) | `tools/fault/fault.test.ts` (4) | **LULUS** | 50/50 klien WebSocket & REST terautentikasi dan online (`status === 'playing'`, 0 offline palsu) dalam 321 ms (jauh di bawah batas 3 menit) dengan penulisan disk ter-debounce (`≤ 10` flush) |
| **Putus jaringan** | TCP WebSocket drop mendadak + putus unggahan HTTP | `tools/fault/fault.test.ts` (5) | **LULUS** | TCP `_socket.destroy()` pada WS mengantrekan perintah ke `pendingCommands` dan langsung mengirimkannya saat soket baru terhubung; putus TCP multipart upload meninggalkan 0 berkas parsial |

---

## 3. Ringkasan Eksekusi Suite Verifikasi

| Repositori | `build` | `lint` | `typecheck` | `test` | `test:contract` | `test:security` | `test:fault` |
|---|---|---|---|---|---|---|---|
| `signage-server` | Lulus (53 rute `ROUTE_ACCESS` + CMS) | Lulus | Lulus | **165/165** | **11/11** | **73/73** | **5/5** |
| `signage-node` | — | Lulus | Lulus | **29/29** | **11/11** | **8/8** | *(Fase 0 node `N0-9`)* |

---

## 4. Temuan Baru, Pertanyaan Terbuka & ADR Terkait
- **Q-01 (Selesai):** Satuan kanonik `hello.ts` ditetapkan **detik epoch** (selaras dengan `X-Ts`), dengan normalisasi kompatibilitas mundur untuk klien lama yang masih mengirim ms (`>= 1e12`) hingga pembaruan `N0-4` di `signage-node`.
- **Q-16 (Terbuka — kompatibilitas SV-17 vs §11):** `/healthz` mempertahankan 3 field minimal `{status, timestamp, database}` + header `X-Server-Time` agar gerbang keamanan `SK0-6` (`SV-17`) tetap hijau sekaligus valid terhadap `healthzResponseSchema` (dengan `uptime_s` opsional).
- **ADR terkait:** Lihat `docs/DECISIONS.md` (`DEC-001`..`DEC-007`) serta laporan gerbang keamanan sebelumnya `reports/k0.md`.
- **Langkah berikutnya:** Melanjutkan **Fase 0 sisi node** (`signage-node`: `N0-1` s.d. `N0-9`) agar pasangan penuh T-18..T-23 lulus lintas repo sebelum memasuki Fase 1 (`S1-1` PostgreSQL).
