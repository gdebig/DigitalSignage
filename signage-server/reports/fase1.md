# Laporan Verifikasi Gerbang Fase 1 — `signage-server`

- **Tanggal verifikasi:** 2026-12-08
- **Lingkungan:**
  - **OS:** Linux `7.0.0-48-generic` (`x86_64`)
  - **Node.js:** `v22.22.1`
  - **pnpm:** `12.23.0`
  - **Mode repositori:** Antarmuka `Repository` mendukung `PgRepository` (PostgreSQL `0001_initial.sql`, `0002_screen_diagnostics.sql`) dan `JsonRepository` (fallback dev/test)
- **Cakupan:** Fase 1 — Kesiapan Produksi (`S1-1` s.d. `S1-8`)
- **Referensi:** `docs/IMPLEMENTATION_PLAN.md`, `docs/PROTOCOL_CONTRACT.md` (v1.2), `docs/TESTING.md`, `docs/SECURITY.md`, `docs/DECISIONS.md`
- **Status Gerbang Fase 1 (`signage-server`):** **LULUS (Otomasi & Harness PG SQL)** — `build` (54 rute `ROUTE_ACCESS` + `@signage/cms`), `lint`, `typecheck`, `test` (**193/193**, 19 berkas), `test:contract` (**11/11**), `test:security` (**73/73**), `test:fault` (**5/5**).
  *(Catatan: binary `docker` & `psql` tidak terpasang di mesin dev sehingga uji `docker compose config` & PostgreSQL kontainer nyata tetap dicatat untuk diverifikasi di lingkungan staging/CI Docker.)*

---

## 1. Ringkasan Tugas Fase 1 (`S1-1` s.d. `S1-8`)

| Tugas | Cakupan Utama | Commit | Status |
|---|---|---|---|
| **S1-1** Antarmuka repositori | Pemisahan kontrak `Repository` async (`JsonRepository` & `PgRepository`), zero akses `db.data` langsung | `bb4997d` | **LULUS** |
| **S1-2** PostgreSQL & migrasi | Skema `migrations/0001_initial.sql`, `PgRepository` berbasis `pg` pool, alat `migrate:json-to-pg` idempoten & uji harness SQL penuh | `56b963d` | **LULUS** |
| **S1-3** Persistensi penuh | Sesi admin (`sessions.json` / tabel `sessions`) & perintah tertunda (`pending-commands.json` / tabel `pending_commands`) bertahan pasca restart | `5910b79` | **LULUS** |
| **S1-4** Kesiapan & backoff PG | `PgReadinessManager` backoff eksponensial, `503 Retry-After` pada HTTP & close `1013` pada WS saat DB sementara tak siap | `892d4f0` | **LULUS** |
| **S1-5** Pengerasan pairing | Kode pairing 8 karakter tanpa huruf ambigu (`PAIRING_CODE_ALPHABET`, `crypto.randomInt`), rate limit 10/menit/IP, penghapusan `raw_token` legacy → `token_hash` constant-time | `97343e8` | **LULUS** |
| **S1-6** Konfigurasi produksi & deploy | Tolak start produksi dengan rahasia/sandi DB bawaan, `show-ca-fingerprint.sh`, `deploy/signage-server.service` (`systemd-analyze verify`), `install.sh --mode bare-metal|docker`, `restore.sh`, perbaikan `compose.yaml` | `c651480` | **LULUS** |
| **S1-7** SSE `/events` | Rute terautentikasi `GET /events` (`ROUTE_ACCESS: device`), stream `welcome`, `pendingCommands`, `manifest.changed`, `cmd.*`, keepalive 25 dtk | `b9cc617` | **LULUS** (`sse-events.test.ts` 2/2) |
| **S1-8** CMS status & diagnosis | `0002_screen_diagnostics.sql`, perekaman telemetri nyata (`free_bytes`, `temp_c`, `error_count`), status `REVOKED`/`IDENTITY UNKNOWN`/`DEGRADED`, screenshot berbasis berkas di CMS | `8b21da0` | **LULUS** (`cms-diagnostics.test.ts` 2/2) |

---

## 2. Verifikasi Gerbang KS-1..KS-7 & T-07 / T-10 / T-17 / T-19

| Kriteria / Uji | Hasil | Bukti |
|---|---|---|
| **KS-1 / T-10 / T-19** Ketahanan crash & DB | **LULUS** | `test:fault` (5/5) + `PgRepository` & `JsonRepository` atomik `.bak` + fail-closed saat korup ganda. |
| **KS-2 / T-22** Reconnect & SSE fallback | **LULUS** | `realtime.test.ts` + `sse-events.test.ts` (fallback 3× gagal WS → `GET /events` menerima `manifest.changed` & perintah). |
| **KS-3** Kode galat autentikasi & pairing | **LULUS** | `auth-errors-hello.test.ts`, `pairing-hardening.test.ts`, `test:contract` (11/11). |
| **KS-4 / T-17** Kesiapan PG & restart penuh | **LULUS (harness SQL)** | `pg-repository.test.ts` & `pg-readiness.test.ts` memverifikasi migrasi, persistensi sesi/pending commands, dan pemulihan pasca PG mati-hidup (`503`/`1013` → `200`). |
| **KS-5** Media Range & unggah atomik | **LULUS** | `media-range-upload.test.ts` (18/18) + unggah streaming 100 MB (RSS < 50 MB). |
| **KS-6 / T-07** 50 klien serentak | **LULUS** | `tools/fault/fault.test.ts`: 50/50 klien WS+REST online & sehat tanpa offline palsu. |
| **KS-7** `/healthz`, `/metrics`, CMS diagnosis | **LULUS** | `ops-healthz.test.ts` + `cms-diagnostics.test.ts` + integrasi end-to-end dengan `signage-node` `N1-7` (`telemetry-host.test.ts`). |
