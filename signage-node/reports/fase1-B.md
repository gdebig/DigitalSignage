# Laporan Verifikasi Gerbang Fase 1 — `signage-node` (Profil B: Mini-PC x86 Linux)

```text
Perangkat: Linux x86_64 (7.0.0-48-generic), Google Chrome 158.0.8127.107, Node v22.22.1, pnpm 12.23.0
Profil: B (mini PC x86-64, Ubuntu/Debian, SSD)      Tanggal: 2026-12-08      Penguji: Otomasi Vitest + apps/host + signage-server nyata
```

- **Cakupan:** Fase 1 (`N1-1` s.d. `N1-10`) pada Profil B (root standar + partisi/direktori state `/var/lib/signage`, RTC bawaan, `apps/host` + Chromium kiosk).
- **Referensi:** `docs/IMPLEMENTATION_PLAN.md`, `docs/PRD.md` (§6 K-1..K-10), `docs/TESTING.md`, `docs/SECURITY.md`, `docs/DECISIONS.md`
- **Status Gerbang Fase 1 (Profil B):** **LULUS (Otomasi & Integrasi Lintas-Repo)** — `build`, `build:sim`, `lint`, `typecheck`, `test` (**112/112**, 24 berkas), `test:contract` (**11/11**), `test:security` (**10/10**), `test:fault` (**6/6**); parity `packages/protocol` & kontrak 100% identik dengan `signage-server` (`diff -rq` 0 perbedaan).

---

## 1. Tabel Kriteria Penerimaan K-1..K-10 (Profil B)

| Kriteria | ID Uji | Hasil | Waktu Ukur | Catatan / Bukti |
|---|---|---|---|---|
| **K-1** `kill -9` & putus daya 3× | T-21 | **LULUS** | **6.772 ms** (3 siklus; < 2,5 dtk/siklus) | `signage-kiosk.sh` membersihkan `Singleton*` & `Preferences`, relaunch otomatis ≤ 10 dtk; `identity.json` & `keys/device.key` (`0600`) utuh di host. |
| **K-2** Jam sistem +1 jam | T-18 | **LULUS** | **505 ms** | `ClockManager` mengoreksi offset melalui `401 clock_skew` (`server-sim`) dan `/healthz` (`signage-server` nyata) tanpa menghapus identitas. |
| **K-3** Server DB kosong | T-20 | **LULUS** | **569 ms** | Node beralih ke `IDENTITY_UNKNOWN`, cache tetap tayang, identitas tidak dihapus, pair ulang manual sukses. |
| **K-4** Reboot cepat < 25 dtk | T-22 | **LULUS** | **475 ms** | Reconnect menggantikan soket lama (`4000 replaced`); `manifest.changed` & `cmd.reload` tiba di soket baru. |
| **K-5** 50 node boot serentak | T-23 | **LULUS** | **< 50 ms** (virtual 15.500 ms) | Boot jitter menyebar 50 koneksi pada rentang 0..15 dtk tanpa lonjakan di `t = 0`. |
| **K-6** Unduh 93 MB putus 60% + restart host | T-24 | **LULUS** | **~1,6 dtk** | `SyncEngine` melanjutkan unduhan Range 8 MiB dari `GET /__media/<sha>/offset`, memverifikasi SHA-256 saat commit, dan menyajikan Range seek 206 tanpa pernah menyajikan `.part`. |
| **K-7** Manifest diubah 1 bit | T-25, SEC-T34 | **LULUS** | **< 100 ms** | Verifikasi ES256 nyata (`@noble/curves` + WebCrypto) menolak manifest termodifikasi, mencatat `manifest_reject`, dan mempertahankan manifest aktif lama. |
| **K-8** Profil Chromium dihapus | T-26 | **LULUS** | **< 200 ms** | Menghapus profil/storage browser tidak memengaruhi `identity.json`, `keys/device.key`, maupun aset di `/__media/*`; node tetap terpasang. |
| **K-9** Hanya listener `127.0.0.1` | T-27, SEC-T32 | **LULUS** | `host.test.ts`, `prod-build.test.ts` | Host menolak pengikatan selain `127.0.0.1`; `start:prod` (`node apps/host/dist/index.js --host 127.0.0.1 --port 5174`) terverifikasi. |
| **K-10** Gateway jaringan, TLS pinning & telemetri nyata | SEC-T35, N1-6..N1-8 | **LULUS** | `net-gateway.test.ts` (537 ms), `telemetry-host.test.ts` (894 ms), `provisioning.test.ts` (694 ms) | Koneksi REST & WSS melalui `/__net/*` menolak CA berbeda & SAN salah; CSP `connect-src 'self'` aktif; telemetri nyata (`free_bytes`, `temp_c`, `error_count`) tampil di CMS `GET /api/v1/screens/:id`; provisioning zero-keyboard + QR + aktivasi dini item pertama lulus. |

---

## 2. Ringkasan Eksekusi Suite Verifikasi Lintas-Repo (Gerbang Fase 1)

| Repositori | `build` | `lint` | `typecheck` | `test` | `test:contract` | `test:security` | `test:fault` |
|---|---|---|---|---|---|---|---|
| `signage-node` | Lulus (`build` + `build:sim`) | Lulus | Lulus | **112/112** (24 berkas) | **11/11** | **10/10** | **6/6** |
| `signage-server` | Lulus (54 rute `ROUTE_ACCESS` + CMS) | Lulus | Lulus | **193/193** (19 berkas) | **11/11** | **73/73** | **5/5** |

Parity kontrak lintas repo (`diff -rq`):
- `packages/protocol/{src,fixtures}` — **identik (0 perbedaan)**
- `docs/PROTOCOL_CONTRACT.md` & `docs/SECURITY_PROTOCOL.md` — **identik (0 perbedaan)**

---

## 3. Keputusan & Langkah Berikutnya
- **ADR terpenuhi:** `DEC-004` (shell `apps/host` + seluruh adaptor `KeyStore`, `Storage`, `DeviceInfo`, `Net` kini selesai penuh termasuk `N1-10` / `AGENTS.md #5`), `DEC-005` (loopback `127.0.0.1`), `DEC-006` (tidak ada auto-wipe identitas), `DEC-007` (kunci eksklusif di host), `DEC-008` (dukungan profil A & B).
- **Verifikasi fisik lapangan:** Reboot fisik mini-PC target (`T-01..T-04`) dan pengukuran 4K HDMI audio dicatat untuk uji perangkat keras sebelum roll-out produksi (`docs/OPEN_QUESTIONS.md` `Q-09`).
- **Langkah berikutnya:** Memasuki **Fase 2 — Fitur piSignage** (`S2-1`/`N2-1` Jadwal & masa berlaku, `S2-2`/`N2-2` Update & rollback, `S2-3`/`N2-3` Daya layar CEC, `S2-4` Provisioning enrollment token & mDNS server, `S2-5` Pelaporan & peringatan).
