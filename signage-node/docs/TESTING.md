# TESTING — signage-node

## 1. Lapisan uji
| Lapisan | Alat | Cakupan |
|---|---|---|
| Unit | Vitest | `clock` (anchor, jam mundur), `classifyAuthFailure`, backoff/jitter, penjadwal, penulisan atomik, `host` (media/state) |
| Kontrak | `pnpm test:contract` | Fixture `packages/protocol` (manifest valid/invalid, badan galat, `hello`, tanda tangan P1363) — identik dengan server |
| Integrasi | Vitest + `tools/server-sim` | Alur pairing, sync, resume, mode rusak (`--fault …`) |
| Injeksi galat | `pnpm test:fault` (skrip bash/Node) | `kill -9`, `kill -STOP`, putus jaringan (`tc netem`/`iptables`), jam bergeser (`faketime`/`date -s`), pemotongan berkas, disk penuh (loop mount kecil) |
| E2E perangkat | Manual terjadwal + Playwright | Profil A dan B pada perangkat nyata; hasil di `reports/` |

## 2. Definisi selesai (per tugas)
1. Uji baru ditulis lebih dulu dan terbukti gagal tanpa perubahan; 2. `lint`, `typecheck`, `test`, `test:contract` hijau; 3. kriteria "Selesai bila" di `IMPLEMENTATION_PLAN.md` terpenuhi dengan bukti (log/keluaran uji); 4. tidak ada uji yang dilemahkan; 5. dokumen terkait (`DECISIONS.md`, `OPEN_QUESTIONS.md`) diperbarui; 6. tidak ada rahasia di log.

## 3. Uji penerimaan perangkat
T-01..T-17 didefinisikan di SDD v2.1.0 §10.11 (reboot, cabut daya, unduhan, aktivasi, tanpa jaringan, jam salah, boot massal, browser mati/beku, provisioning massal, update gagal, CEC, root read-only, PostgreSQL). Tambahan v2.1:

| ID | Skenario | Cara | Lulus bila | Otomasi |
|---|---|---|---|---|
| T-18 | Jam node +1 jam saat boot | `date -s` / `faketime`; `server-sim --fault clock_skew` | `401 clock_skew` → koreksi → ulang 1× → tersambung; identitas utuh | `test:fault` |
| T-19 | `db.json` server terpotong lalu server start | (sisi server) pasangkan dengan node hidup | Server memuat `.bak` atau menolak start; node tidak menghapus identitas | server `test:fault` |
| T-20 | Server start dengan DB kosong, node lama aktif | `server-sim --fault device_not_found` | Cache tayang; lencana; identitas utuh; pair ulang manual berhasil | `test:fault` |
| T-21 | Cabut daya/`kill -9` 3× berturut-turut | Skrip + (perangkat) cabut fisik | Tiap boot tayang ≤ 60 dtk; `identity.json` valid | `test:fault` + manual |
| T-22 | Reboot node <25 dtk saat server masih mencatat soket lama | `server-sim` tahan soket lama | `manifest.changed`/perintah tiba di soket baru | `test:fault` |
| T-23 | 50 node menyala bersamaan | 50 klien simulasi | Koneksi tersebar ≥ 15 dtk; tanpa penolakan massal | `test:fault` |
| T-24 | Unduhan 93 MB putus pada 60% + daya mati | `tc`/kill di tengah | Lanjut dari `.part`; SHA-256 cocok; tak ada berkas parsial disajikan | `test:fault` |
| T-25 | Manifest dimodifikasi 1 bit | Fixture invalid | Ditolak; `manifest_reject`; manifest lama tayang | unit + kontrak |
| T-26 | Profil Chromium dihapus | `rm -rf` profil lalu restart | Identitas/aset pulih dari host; tetap terpair | `test:fault` |
| T-27 | Listener | `ss -ltnp` | Hanya `127.0.0.1:5174` untuk proses node | `test:fault` |
| T-28 | Item media rusak / playlist kosong | Aset korup, manifest kosong | Dilewati ≤ 2 dtk; `fallback.html`; layar tak kosong | Playwright |
| T-29 | Disk hampir penuh (<10%) | Loop mount kecil | GC jalan; unduhan baru ditolak; `disk_low` terkirim; tayangan tetap | `test:fault` |
| T-30 | Kunci tak bocor | `grep` log dan `localStorage` | Tidak ada JWK privat/token/PIN | unit + manual |

## 4. Templat laporan perangkat (`reports/<fase>-<profil>.md`)
```
Perangkat: <model, RAM, penyimpanan, OS, versi Chromium, versi Node>
Profil: A | B      Tanggal:      Penguji:
| ID uji | Hasil (LULUS/GAGAL) | Waktu ukur (mis. boot→tayang) | Catatan/log |
Temuan baru:   Keputusan/ADR terkait:
```

## 5. Metrik yang diukur
Waktu boot→tayang (target ≤ 60 dtk), waktu pemulihan peramban (≤ 10 dtk), waktu pemulihan beku (≤ 90 dtk), puncak memori renderer saat unduhan, jumlah koneksi/menit saat boot massal, `error_count`.

## 5. Uji keamanan
Daftar lengkap `SEC-T01..T44` ada di `SECURITY.md` (server: T01–T17, protokol T20–T29; node: T30–T44) dan dijalankan dengan `pnpm test:security`. Alat: `testssl.sh`, `nmap`, OWASP ZAP baseline, Trivy, `pnpm audit`, `gitleaks`, `lynis`, `systemd-analyze security`. Laporan per gerbang di `reports/k0.md`, `k1*.md`, `pentest.md`. Gerbang keamanan adalah syarat rilis: tidak ada rilis dengan uji SEC-T yang gagal.
