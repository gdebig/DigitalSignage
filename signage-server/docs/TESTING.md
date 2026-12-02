# TESTING — signage-server

## 1. Lapisan uji
| Lapisan | Alat | Cakupan |
|---|---|---|
| Unit | Vitest | `JsonRepository` (atomik, debounce, `.bak`), parser `Range`, `deny()`/kode galat, validasi `hello`, klem manifest |
| Kontrak repositori | Vitest | Suite yang sama dijalankan terhadap `JsonRepository` dan `PgRepository` (Testcontainers/PG lokal) |
| Kontrak protokol | `pnpm test:contract` | Fixture bersama dengan node: manifest, badan galat, tanda tangan P1363 |
| Integrasi | Vitest + Fastify inject + klien WS | Pairing, manifest, aset, WS (dua soket), perintah antre |
| Injeksi galat | `pnpm test:fault` | `kill -9` saat flush, truncate `db.json`, PG mati, dua proses, 50 klien, jam bergeser |
| Beban | k6 | 50–100 klien WS + polling; boot massal |
| E2E | Playwright | CMS: pairing, publish, status |

## 2. Definisi selesai
Uji ditulis lebih dulu dan gagal; `lint`, `typecheck`, `test`, `test:contract` hijau; kriteria "Selesai bila" terpenuhi dengan bukti; kontrak diperbarui di **kedua** repo bila berubah; tidak ada uji yang dilemahkan; tidak ada rahasia/`db.json` pengguna di log atau repo.

## 3. Uji khusus v2.1
| ID | Skenario | Lulus bila | Tugas |
|---|---|---|---|
| T-10 | `kill -9` server saat `flush` | Boot dengan data valid (`db.json` atau `.bak`); tercatat di audit | S0-2 |
| T-19 | `db.json` terpotong/rusak | `.bak` dipakai; jika keduanya rusak, server menolak start | S0-2 |
| T-31 | `app`+`worker` berjalan, pairing baru | Perangkat tidak hilang | S0-3 |
| T-22 | Soket baru sebelum soket lama ditutup | Perintah dan `manifest.changed` tiba di soket baru | S0-4 |
| T-32 | Soket tanpa `pong` | Ditutup ≤ 50 dtk | S0-4 |
| T-33 | Tiap kasus auth gagal | `code` + `server_time` sesuai kontrak §3; klien lama tetap jalan | S0-5 |
| T-34 | `hello` ts di luar toleransi / replay | Ditolak | S0-5 |
| T-35 | `Range` (≥10 kasus) | Sesuai kontrak §8 | S0-6 |
| T-36 | Unggah 100 MB, putus di tengah | Tidak ada berkas bernama hash parsial; RSS terkendali | S0-6 |
| T-37 | `/healthz` saat repository mati | 503 `database:down`; `timestamp` ada | S0-7 |
| T-07 | 50 klien serentak | Semua online ≤ 3 menit; tanpa offline palsu | S0-8 |
| T-17 | PG `kill -9` + cabut daya host saat publish | Publish lengkap atau tidak sama sekali; node reconnect tanpa alarm palsu | S1-2 |
| T-38 | Start server sebelum PG | Healthy otomatis saat PG hidup | S1-4 |
| T-39 | Migrasi `db.json`→PG | Data identik; perangkat lama tetap terautentikasi | S1-2/S1-5 |
| T-40 | Produksi dengan rahasia bawaan | Server menolak start | S1-6 |
| T-41 | Reboot host server | Layanan hidup otomatis; node kembali online ≤ 3 menit | S1-6 |
| T-42 | Jadwal di manifest (golden) | Manifest deterministik; node mengevaluasi sesuai zona | S2-1 |

## 4. Templat laporan (`reports/<fase>.md`)
Lingkungan (OS, Node, PG, mode), daftar uji dengan LULUS/GAGAL + bukti, temuan baru, ADR terkait.

## 5. Uji keamanan
Daftar lengkap `SEC-T01..T44` ada di `SECURITY.md` (server: T01–T17, protokol T20–T29; node: T30–T44) dan dijalankan dengan `pnpm test:security`. Alat: `testssl.sh`, `nmap`, OWASP ZAP baseline, Trivy, `pnpm audit`, `gitleaks`, `lynis`, `systemd-analyze security`. Laporan per gerbang di `reports/k0.md`, `k1*.md`, `pentest.md`. Gerbang keamanan adalah syarat rilis: tidak ada rilis dengan uji SEC-T yang gagal.
