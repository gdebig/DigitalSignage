# Laporan Verifikasi Gerbang Fase 0 — `signage-node`

```text
Perangkat: Linux x86_64 (7.0.0-48-generic), Google Chrome 158.0.8127.107, Node v22.22.1, pnpm 12.23.0
Profil: B (simulasi & integrasi host Linux)      Tanggal: 2026-12-08      Penguji: Otomasi Vitest + server-sim + signage-server nyata
```

- **Cakupan:** Fase 0 — Hotfix Ketahanan & Kiosk Linux (`N0-1` s.d. `N0-9`)
- **Referensi:** `docs/IMPLEMENTATION_PLAN.md`, `docs/PROTOCOL_CONTRACT.md` (v1.2), `docs/TESTING.md`, `docs/SECURITY.md`, `docs/DECISIONS.md`
- **Status Gerbang Fase 0 (`signage-node`):** **LULUS (Otomasi & Integrasi Lintas-Repo)** — `build:web`, `build:sim`, `lint`, `typecheck`, `test` (**78/78**), `test:contract` (**11/11**), `test:security` (**8/8**), dan `test:fault` (**6/6**) lulus seluruhnya; parity `packages/protocol` & kontrak 100% identik dengan `signage-server`.
  *(Catatan: verifikasi fisik reboot/cabut daya perangkat keras `T-01..T-04` pada Raspberry Pi / Mini-PC target dicatat sebagai prasyarat lapangan di `docs/OPEN_QUESTIONS.md` `Q-09`.)*

---

## 1. Ringkasan Tugas Fase 0 (`N0-1` s.d. `N0-9`)

| Tugas | Cakupan Utama | Commit | Status |
|---|---|---|---|
| **N0-1** Simulator mode rusak | `tools/server-sim` mendukung `--fault clock_skew\|device_not_found\|device_revoked\|nonce_reused\|device_not_paired\|invalid_token\|bad_signature\|bad_request_auth`, `GET /healthz`, loopback `127.0.0.1` | `ff5ff39` | **LULUS** (`server-sim.test.ts` 8/8) |
| **N0-2** Bootstrap jam & jangkar persisten | `ClockManager` (`bootstrapFromHealthz()`, `startPeriodicAnchorPersistence(60s)`, `getRawNowMs()`), penyelarasan `hello.ts` ke detik epoch (`Q-01` selesai) | `2e1e9fe` | **LULUS** (`clock.test.ts` 4/4) |
| **N0-3** Klasifikasi gagal-auth | `classifyAuthFailure()`, larangan auto-wipe `player_config`/kunci, status `IDENTITY_UNKNOWN` (cache tetap tayang + lencana) & `REVOKED` (layar netral + hentikan jadwal), tombol pair ulang operator di belakang `Ctrl+S` + PIN + konfirmasi ganda | `1ad9b70` | **LULUS** (`auth-failure.test.ts` 7/7) |
| **N0-4** Backoff, jitter & reconnect tunggal | Konstanta `BOOT_JITTER_MAX_SECONDS=15` & `POLLING_INTERVAL_SECONDS=30` identik di kedua repo; backoff `1→60 dtk` ±20%, `Retry-After`, penutupan soket lama sebelum buka baru, polling 30 dtk + uji balik WS tiap 5 menit | `cd4dfd8` | **LULUS** (`connection.test.ts` 6/6) |
| **N0-5** Unit systemd & skrip autostart | `deploy/linux/{signage-node.service, signage-kiosk.sh, signage-kiosk.desktop, node.env.example, fallback.html, install-autostart.sh}`; lulus `bash -n`, `systemd-analyze verify`, & `--dry-run` | `7e1ee92` | **LULUS** (`deploy-linux.test.ts` 6/6) |
| **N0-6** Build produksi & peluncuran | `build:web`, `start:prod` (`127.0.0.1:5174`), `resolveProxyTargets(env)` membaca `SERVER_URL` untuk `/api`, `/ws`, `/healthz` | `5d5a14a` | **LULUS** (`prod-build.test.ts` 3/3) |
| **N0-7** Autoplay & Chromium | Helper `attemptVideoAutoplay()` (suara otomatis + fallback mute/lencana), 9 flag wajib kiosk, pembersih `Singleton*` & `Preferences` tiap iterasi, relaunch `kill -9` ≤ 10 dtk | `9ff7e8d` | **LULUS** (`kiosk-autoplay.test.ts` 4/4) |
| **N0-8** Cadangan tampilan & lewati item rusak | `apps/web/public/fallback.html` + route `/fallback`, `Scheduler.reportItemFailure()`, `Renderer.renderFallback()` + `attachMediaFailureGuard()` (≤ 2 dtk), `error_count` nyata di heartbeat & event `render_error` | `e34b2cd` | **LULUS** (`fallback-render.test.ts` 5/5) |
| **N0-9** Uji injeksi galat & laporan Fase 0 | `tools/fault/fault.test.ts` (`pnpm test:fault`), dukungan T-22/T-25 di `server-sim`, dan laporan `reports/fase0.md` | *(commit ini)* | **LULUS** (`test:fault` 6/6) |

---

## 2. Tabel Hasil Uji Penerimaan & Injeksi Galat (`TESTING.md` §3–§4)

| ID uji | Hasil (LULUS/GAGAL) | Waktu ukur | Catatan/log |
|---|---|---|---|
| **T-18** (Jam node +1 jam saat boot) | **LULUS** | **484 ms** | Terhadap `server-sim --fault clock_skew`: menerima `401 clock_skew` → koreksi offset `-3.600.000 ms` → ulang 1× → `syncManifest()` sukses & identitas utuh. Terhadap `signage-server` nyata: `bootstrapFromHealthz()` via `GET /healthz` (`X-Server-Time`) → `syncManifest()` langsung sukses (`authStatus === 'OK'`). |
| **T-20** (Server DB kosong / `device_not_found`) | **LULUS** | **519 ms** | Node memuat manifest cache dari `signage-server` nyata lalu diarahkan ke server DB kosong (`401 device_not_found`): beralih ke `IDENTITY_UNKNOWN`, cache tetap tayang, `player_config` tidak dihapus; pair ulang manual ke server baru memulihkan status ke `OK`. |
| **T-21** (`kill -9` berulang 3× berturut-turut) | **LULUS** | **6.771 ms** (3 siklus; tiap relaunch **< 2,5 dtk**, target ≤ 10 dtk) | `deploy/linux/signage-kiosk.sh` dengan mock Chromium: 3× `SIGKILL` berturut-turut memicu pembersihan `SingletonLock` & `Preferences` (`exited_cleanly: true`, `exit_type: "Normal"`) dan relaunch otomatis ≤ 10 dtk; keluar bersih (`exit 0`) saat `SIGTERM`. |
| **T-22** (Reconnect WS cepat < 25 dtk saat soket lama aktif) | **LULUS** | **430 ms** | Terhadap `server-sim` DAN `signage-server` nyata: soket B menggantikan soket A (server menutup A dengan `4000 replaced`); `manifest.changed` dan `cmd.reload` diterima di soket B tanpa terhapus oleh penutupan soket A. |
| **T-23** (50 node menyala bersamaan) | **LULUS** | **< 50 ms** (virtual clock `15.500 ms`) | 50 instance `ConnectionManager` dengan `bootJitterMaxSeconds = 15`: pada `t = 0` hanya `≤ 2` koneksi; seluruh 50 koneksi tersebar merata pada rentang `0..15.000 ms` (sebaran `≥ 14.000 ms`, 50 waktu unik). |
| **T-25** (Manifest dimodifikasi 1 bit) | **LULUS** | **< 100 ms** | Manifest `v2` yang dimodifikasi 1 karakter sesudah ditandatangani ditolak (`syncManifest() === false`), event `manifest_reject` tercatat, dan manifest valid `v1` tetap tayang di `Scheduler`. *(Catatan: verifikasi ES256 di konteks browser non-aman akan dituntaskan di `N1-5`.)* |
| **T-27** (Listener loopback saja) | **LULUS** | `prod-build.test.ts` | Proses `vite preview --host 127.0.0.1` diverifikasi dengan `ss -ltn` hanya mengikat `127.0.0.1` (0 listener `0.0.0.0` / `::`). |
| **T-28** (Item media rusak / playlist kosong) | **LULUS** | `fallback-render.test.ts` (≤ 2.000 ms) | Aset hilang / error elemen media `<video>` & `<img>` / hang 2 dtk dilewati `≤ 2 dtk`, `error_count` naik dan tercermin di heartbeat, event `render_error` tercatat; playlist kosong & semua item gagal merender iframe `/fallback.html` (tidak pernah layar kosong). |
| **T-01..T-04** (Reboot & cabut daya fisik perangkat target) | **PRASYARAT LAPANGAN** | *(belum diukur fisik)* | Memerlukan perangkat target Linux/Raspberry Pi nyata (Profil A/B); dicatat di `docs/OPEN_QUESTIONS.md` (`Q-09`) bersama verifikasi `shellcheck` penuh. |

---

## 3. Ringkasan Eksekusi Suite Verifikasi Lintas-Repo

| Repositori | `build` | `lint` | `typecheck` | `test` | `test:contract` | `test:security` | `test:fault` |
|---|---|---|---|---|---|---|---|
| `signage-node` | Lulus (`build:web` + `build:sim`) | Lulus | Lulus | **78/78** (14 berkas) | **11/11** | **8/8** | **6/6** |
| `signage-server` | Lulus (53 rute `ROUTE_ACCESS` + CMS) | Lulus | Lulus | **165/165** | **11/11** | **73/73** | **5/5** |

Parity kontrak lintas repo (`diff -rq`):
- `packages/protocol/{src,fixtures,test}` — **identik (0 perbedaan)**
- `docs/PROTOCOL_CONTRACT.md` & `docs/SECURITY_PROTOCOL.md` — **identik (0 perbedaan)**

---

## 4. Temuan Baru, Pertanyaan Terbuka & ADR Terkait
- **Temuan baru:**
  - `fetch()` bawaan Node (undici) menahan koneksi HTTP/1.1 keep-alive sehingga penutupan server Fastify pada uji beruntun memerlukan `server.closeAllConnections?.()` pada teardown agar deterministik (< 5 ms).
  - `server-sim` ditingkatkan untuk melacak soket aktif per `device_id` (`4000 replaced`, `broadcastManifestChanged()`) serta mode `setTamperManifest(true)` agar skenario T-22 dan T-25 dapat dijalankan offline tanpa bergantung penuh pada `signage-server`.
- **Pertanyaan terbuka terkait (`docs/OPEN_QUESTIONS.md`):**
  - `Q-09`: Menjalankan `shellcheck deploy/linux/*.sh` di CI/target Linux serta verifikasi fisik `T-01..T-04` pada perangkat Raspberry Pi / Mini-PC Profil A/B.
  - Verifikasi tanda tangan manifest ES256 di konteks browser non-aman (`@noble/curves`) dijadwalkan pada **Fase 1 (`N1-5`)**.
- **Keputusan/ADR terkait:** `docs/DECISIONS.md` (`DEC-001`..`DEC-007`), `reports/k0.md`, dan `../signage-server/reports/fase0.md`.
- **Langkah berikutnya:** Seluruh **Fase K0** dan **Fase 0** pada kedua repositori (`signage-server` & `signage-node`) telah tuntas; siap memasuki **Fase 1** (`S1-1` Antarmuka repositori & `S1-2` PostgreSQL di server; `N1-1` `apps/host` di node).
