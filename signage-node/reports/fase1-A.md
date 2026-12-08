# Laporan Verifikasi Gerbang Fase 1 — `signage-node` (Profil A: Root Read-Only)

```text
Perangkat: Simulasi Profil A (Linux x86_64 7.0.0-48-generic, Node v22.22.1, pnpm 12.23.0, root aplikasi read-only 0555 + partisi data terisolasi)
Profil: A (Raspberry Pi 4/5 — root read-only overlay + SIGNAGE_DATA)      Tanggal: 2026-12-08      Penguji: Otomasi Vitest + apps/host + signage-server nyata
```

- **Cakupan:** Fase 1 (`N1-1` s.d. `N1-10`) — Shell Host (`apps/host`), Media Streaming & Resume, Aktivasi Atomik & Rollback, Verifikasi ES256 Nyata, Watchdog, Telemetri & Antrean Event JSONL, Provisioning Zero-Keyboard, Profil Root Read-Only (`signage-maintenance`), dan Gateway Jaringan & TLS Pinning.
- **Referensi:** `docs/IMPLEMENTATION_PLAN.md`, `docs/PRD.md` (§6 K-1..K-10), `docs/TESTING.md`, `docs/SECURITY.md`, `docs/DECISIONS.md`
- **Status Gerbang Fase 1 (Profil A):** **LULUS (Otomasi & Integrasi Lintas-Repo)** — `build`, `build:sim`, `lint`, `typecheck`, `test` (**112/112**, 24 berkas), `test:contract` (**11/11**), `test:security` (**10/10**, termasuk `SEC-T34` & `SEC-T35`), `test:fault` (**6/6**).
  *(Catatan: verifikasi fisik perangkat Raspberry Pi 4/5 nyata dengan `raspi-config nonint enable_overlayfs` dan cabut kabel daya fisik tetap dicatat sebagai prasyarat lapangan di `docs/OPEN_QUESTIONS.md` `Q-03` & `Q-09`.)*

---

## 1. Ringkasan Tugas Fase 1 (`N1-1` s.d. `N1-10`)

| Tugas | Cakupan Utama | Commit | Status |
|---|---|---|---|
| **N1-1** Kerangka `apps/host` | Host loopback ketat `127.0.0.1`, proteksi ND-10 (`Host`/`Origin`/`Sec-Fetch-Site`/`X-Signage-Host`), `identity.json`/`kv.json` atomik `0600` + `.bak`, `keys/device.key` (`0600`) + `POST /__sign`, `sd_notify READY=1`, migrasi `localStorage` (`SEC-T33`) | `21cc831` | **LULUS** (`apps/host/test/host.test.ts` 5/5) |
| **N1-2** Penyimpanan media di host | `HostMediaStore`: `PUT /__media/<sha>.part?offset=N` (409 non-sequential), `POST /__media/<sha>/commit` (422 hash mismatch + `fsync` + `rename`), `GET/HEAD /__media/<sha>` Range 206/416 (committed only), uji aset nyata 93 MiB | `430a842` | **LULUS** (`apps/host/test/media.test.ts` 4/4) |
| **N1-3** Unduhan resumable & GC 24 jam | `SyncEngine` potongan Range 8 MiB, resume dari `getPartialAssetOffset`, retry eksponensial per potongan, worker-pool `download_parallel`, GC pasca-aktivasi 24 jam (`asset_gc_unreferenced`) | `018bebc` | **LULUS** (`packages/player-core/test/resumable-download.test.ts` 3/3) |
| **N1-4** Aktivasi atomik & rollback | `manifests/active.json` & `active.prev.json` (`0600` + `.bak`), 3× retry aset, skip item non-kritis (`entry_skipped`) vs tahan item kritis, rollback otomatis saat boot, proteksi aset `prevManifest` | `d8c84f5` | **LULUS** (`packages/player-core/test/atomic-activation.test.ts` 2/2) |
| **N1-5** Verifikasi tanda tangan nyata | Hapus semua fallback `return true` (`NF-02`), ES256 nyata via `@noble/curves` P-256 (`{ lowS: false }`) + WebCrypto + RFC 8785, pinning `pinned_server_signing_keys`, rotasi kunci tepercaya (`SC-19`), anti-replay/audiens/kedaluwarsa/`serial` (`SEC-T34`) | `fe6404e` | **LULUS** (`signature-verification.test.ts` 5/5 + `SEC-T34`) |
| **N1-6** Watchdog & pemulihan bertingkat | `POST /__alive` (10 dtk), `sd_notify WATCHDOG=1` hanya bila denyut ≤ 60 dtk, `WatchdogSec=60`, `run/running.lock` + deteksi `unclean_shutdown` → verifikasi integritas media di latar, eskalasi kiosk 3× restart / 5× reboot (penjaga 10 menit) | `ff8f7d9` | **LULUS** (`apps/host/test/watchdog.test.ts` 4/4) |
| **N1-7** Telemetri nyata & antrean JSONL | `GET /__sysinfo` (`statfs`, CPU, mem, `/sys/class/thermal`, uptime), `POST /__screenshot` (`grim`/`scrot`/`import`, hapus kanvas palsu `NF-07`), `events/queue.jsonl` (`0600`, FIFO 1000, idempoten, tahan `kill -9`), nilai nyata tampil di CMS | `2acfcde` | **LULUS** (`apps/host/test/telemetry-host.test.ts` 2/2) |
| **N1-8** Provisioning & first boot | Baca `/boot/firmware/signage-node.json` → `<stateDir>/signage-node.json` → env + mDNS `_signage._tcp`, layar "Menunggu server" + alamat dicoba, auto-register tanpa keyboard (kode + QR SVG), aktivasi dini item pertama pada first boot | `9efbf44` | **LULUS** (`apps/host/test/provisioning.test.ts` 3/3) |
| **N1-9** Profil root read-only (Profil A) | `deploy/linux/signage-maintenance` (`on|off|status`, auto-off 60 mnt ND-02), verifikasi jalur tulis `/var/lib/signage` + `--overlay` terakhir di `install-autostart.sh`, seed `.bak` atomik pada penulisan pertama, uji **T-16** 10× putus daya | `40300fe` | **LULUS** (`test/readonly-profile.test.ts` 3/3) |
| **N1-10** Gateway jaringan & TLS pinning | `apps/host/src/net.ts` (`/__net/fetch`, `/__net/ws`), `PinnedCaHttpsAgent` memverifikasi SAN + masa berlaku + rantai X.509 + SHA-256 root CA = `ca_fingerprint` sebelum 1 byte data dikirim (`SEC-T35`), `HostNetAdapter`, CSP `connect-src 'self'` | `782ac4d` | **LULUS** (`apps/host/test/net-gateway.test.ts` 1/1 + `SEC-T35`) |

---

## 2. Tabel Kriteria Penerimaan K-1..K-10 (Profil A)

| Kriteria | ID Uji | Hasil | Bukti / Waktu Ukur |
|---|---|---|---|
| **K-1** `kill -9` & putus daya berulang | T-21, T-16 | **LULUS (otomasi)** | 3× `SIGKILL` kiosk pulih < 2,5 dtk/siklus (`fault.test.ts`); 10× putus daya unduh/aktivasi di bawah root read-only `0555` (`readonly-profile.test.ts`, 621 ms) tanpa korupsi & identitas utuh. *(Cabut daya fisik perangkat Pi: prasyarat lapangan.)* |
| **K-2** Jam sistem +1 jam | T-18 | **LULUS** | Koreksi otomatis via `401 clock_skew` & `/healthz` (`X-Server-Time`) dalam 505 ms, identitas utuh. |
| **K-3** Server DB kosong | T-20 | **LULUS** | Status `IDENTITY_UNKNOWN`, cache tetap tayang, identitas utuh, pair ulang manual sukses (569 ms). |
| **K-4** Reboot cepat < 25 dtk | T-22 | **LULUS** | Soket lama ditutup `4000 replaced`, `manifest.changed` & perintah tiba di soket baru (475 ms). |
| **K-5** 50 node boot serentak | T-23 | **LULUS** | Koneksi tersebar 0..15.000 ms (sebaran ≥ 14.000 ms, 50 waktu unik). |
| **K-6** Unduh 93 MB putus 60% + daya mati | T-24 | **LULUS** | Lanjut dari `.part`, SHA-256 cocok, tidak menyajikan parsial, delta heap < 100 MB (`resumable-download.test.ts`). |
| **K-7** Manifest diubah 1 bit | T-25, SEC-T34 | **LULUS** | Ditolak di semua mode (`@noble/curves` + WebCrypto), `manifest_reject` tercatat, manifest lama tetap tayang. |
| **K-8** Profil Chromium dihapus | T-26 | **LULUS** | Identitas (`identity.json`), kunci (`keys/device.key`), dan aset (`/__media/*`) pulih 100% dari host (`host.test.ts`). |
| **K-9** Hanya listener `127.0.0.1` | T-27, SEC-T32 | **LULUS** | `assertLoopbackHost()` menolak non-loopback; proses produksi hanya mengikat `127.0.0.1:5174`. |
| **K-10** Profil A (root read-only) & TLS pinning | T-16, SEC-T35 | **LULUS (otomasi)** | Seluruh penulisan terkungkung di `/var/lib/signage`, `signage-maintenance` + `--overlay` terakhir teruji, TLS CA mismatch & SAN salah ditolak sebelum 1 byte terkirim. |

---

## 3. Temuan Baru & Catatan Lapangan
- **Temuan teknis selama Fase 1:**
  1. `@noble/curves` v2.4.0 default `lowS: true` menolak ~40% tanda tangan ES256 OpenSSL valid → disetel `{ lowS: false }` di `signer.ts`.
  2. Penulisan pertama berkas atomik sebelumnya belum membuat `.bak` sampai penulisan kedua → diperbaiki di `storage.ts` (`N1-9`) agar `.bak` langsung di-seed saat penulisan pertama (lulus T-16 10× putus daya).
  3. Node.js `https.Agent({ rejectUnauthorized: false, checkServerIdentity })` tidak memanggil `checkServerIdentity` saat `rejectUnauthorized: false` → diselesaikan dengan `PinnedCaHttpsAgent` (`createConnection` async menunggu `secureConnect` + `verifyPinnedTlsChain` sebelum menyerahkan soket).
- **Verifikasi lapangan tertunda (`docs/OPEN_QUESTIONS.md`):** `Q-03` (`raspi-config nonint enable_overlayfs` pada image Raspberry Pi OS fisik) dan `Q-09` (uji fisik T-01..T-04 & `shellcheck` di target hardware).
