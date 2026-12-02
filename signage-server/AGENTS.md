# AGENTS.md — signage-server

Instruksi untuk agen pengembang (Antigravity). **Baca berkas ini lebih dulu, lalu `docs/`.**
Sumber kebenaran: SDD v2.1.0 (ringkasan di `docs/`). Bila ada konflik, `docs/PROTOCOL_CONTRACT.md` (v1.2, identik dengan repo node) menang untuk antarmuka node; SDD menang untuk lainnya.

## Tujuan
Server digital signage on-premise (Ubuntu Server LTS; Docker Compose **atau** bare-metal) untuk satu organisasi, satu LAN. CMS web + API + realtime + manifest bertanda tangan. Server tidak pernah membuka koneksi ke node.

**Prioritas saat ini (v2.1.0):** server harus **tahan restart/mati listrik** (tidak kehilangan perangkat terdaftar), **berperilaku benar untuk node yang restart/reconnect massal**, dan memberi node sinyal galat yang tepat agar node tidak menghapus identitasnya.

## Dokumen yang harus dibaca (berurutan)
| Berkas | Isi |
|---|---|
| `docs/PRD.md` | Kebutuhan server (AS-01..AS-32) dan kriteria penerimaan |
| `docs/ARCHITECTURE.md` | Komponen, status implementasi (as-built), modul, alur |
| `docs/PROTOCOL_CONTRACT.md` | Kontrak v1.1 (kode galat, aturan koneksi, Range) |
| `docs/IMPLEMENTATION_PLAN.md` | Tugas bernomor berurutan (S0-*, S1-*, S2-*) |
| `docs/TESTING.md` | Strategi uji, injeksi galat, definisi selesai |
| `docs/SECURITY.md` | Keamanan server (SV-01..SV-28), temuan SF-xx, uji SEC-T01..T29 |
| `docs/SECURITY_PROTOCOL.md` | Keamanan komunikasi (SC-01..SC-21), identik dengan repo node |
| `docs/DECISIONS.md` | ADR (baca DEC-004..DEC-007) |
| `docs/OPEN_QUESTIONS.md` | Pertanyaan terbuka |

## Status kode saat ini (audit 2026-12-01) — jangan dianggap sudah benar
- **PostgreSQL belum diimplementasikan**: `pg` di dependensi dan `DATABASE_URL` dibaca, tetapi `Database` = `Map` di memori + `db.json` (S-01). `/healthz` menyatakan `database:'connected'` secara statis.
- `db.json` ditulis non-atomik (`writeFileSync`) di setiap `saveX`, termasuk screenshot base64; gagal muat → mulai kosong diam-diam (S-02). `worker.ts` membuat `Database` kedua yang menulis berkas yang sama (S-03).
- `RealtimeService`: `close` menghapus soket baru; tidak ada pemeriksaan `pong`; `hello` tanpa validasi `ts`/nonce (S-04, S-07).
- 401 perangkat tanpa `code` (S-05). `events`, `proofOfPlay`, `sessions`, `pendingCommands` tidak persisten (S-06).
- Range: `end>=size` → 416, `bytes=-n` tidak ditangani; unggahan lewat buffer dan tulis non-atomik (S-09).
- Manifest tanpa jadwal; playlist kosong → semua media (S-10). Default tidak aman: cookie secret, `Admin123456!`, `ROOT_CA_FINGERPRINT` penanda-tempat, sandi DB di compose, `/metrics` tanpa auth (S-11). Tidak ada unit systemd untuk bare-metal; compose memiliki volume ganda dan `Caddyfile` merute `/events` yang tidak ada (S-12).

## Stack (jangan diganti tanpa persetujuan)
Node.js 22 LTS + TypeScript (strict), monorepo pnpm. Fastify, `ws`, SSE manual. **Penyimpanan melalui antarmuka `Repository`** dengan dua implementasi (DEC-004): `PgRepository` (PostgreSQL 16, **standar produksi dan wajib > ±20 layar**) dan `JsonRepository` (`db.json`, hanya pengembangan/instalasi kecil, dengan jaminan atomik). Pemilihan: `DATABASE_URL` terisi → Pg. Caddy (reverse proxy + CA internal). FFmpeg, `clamscan`, Playwright, LibreOffice per tugas. CMS: React + Vite + TypeScript. Uji: Vitest, Playwright, k6. Tanpa Redis/MediaMTX.

## Struktur repo
```
apps/server        # proses `app` (api+realtime) dan `worker`
  src/db/          # repository.ts (antarmuka), json-repository.ts, pg-repository.ts, migrations/
apps/cms           # SPA admin
packages/protocol  # tipe + JSON Schema + fixture kontrak (dibagi dengan node)
packages/engine    # RRULE/playlist (bersama node)
deploy/            # compose.yaml, Caddyfile, .env.example, install.sh, backup.sh, signage-server.service (BARU)
docs/
```

## Perintah
`pnpm i` · `pnpm dev` · `pnpm lint` · `pnpm typecheck` · `pnpm test` · `pnpm test:contract` · `pnpm test:e2e` · `pnpm test:fault` (BARU) · `pnpm build` · `docker compose up -d`.
Sebelum menyatakan tugas selesai: `lint`, `typecheck`, `test`, `test:contract` hijau **dan** kriteria "Selesai bila" tugas terpenuhi.

## Aturan keras
1. Hanya port 443 (80 redirect) terbuka dari proxy; DB tidak pernah terbuka ke luar jaringan Docker. Mode bare-metal: aplikasi hanya `127.0.0.1` di belakang Caddy kecuali ada alasan yang dicatat di ADR.
2. Server TIDAK memulai koneksi ke node.
3. Manifest dan perintah ditandatangani ES256 atas JSON kanonik RFC 8785. Kunci tidak pernah di image/git; `signing-key.json` `0600`.
4. `/api/v1/player/*` wajib lolos tanda tangan perangkat + nonce (±5 menit). **Setiap penolakan memakai badan `{error, code, server_time}`** (kontrak §3). `X-Server-Time` pada semua respons.
5. Kata sandi Argon2id (tugas migrasi dari yang ada); MFA TOTP Admin; cookie HttpOnly/Secure/SameSite=Strict; CSRF pada mutasi.
6. Tanpa SMTP, SSO, MDM, produk berbayar/proprietary. Jangan menyebut nama produk pembanding di kode.
7. Parameter bersama dari `PROTOCOL_CONTRACT.md` §2 lewat satu modul `constants`.
8. Worker snapshot dengan egress terbatas, anti-SSRF.
9. Tanpa transcoding bila berkas sudah kompatibel; satu pekerjaan sekaligus.
10. Anggaran penyimpanan dan retensi sesuai PRD.
11. RAM idle < ~1,5 GB dengan 15 layar (ukur).
12. **Satu penulis state.** Hanya proses `app` yang menulis `db.json`/PostgreSQL untuk entitas inti; `worker` memakai repositori yang sama (Pg) atau tidak menulis entitas yang dimiliki `app`. Dilarang dua proses menulis `db.json`.
13. **Penulisan berkas kritis atomik** (`.tmp` → `fsync` → `rename`, direktori `fsync`); muat: utama → `.bak` → **hentikan dengan pesan jelas** (jangan mulai kosong diam-diam). `SIGTERM/SIGINT` memanggil `flush()` sebelum keluar.
14. **Satu koneksi WS aktif per perangkat**; penutupan soket lama tidak boleh menghapus entri soket baru; soket tanpa `pong` dalam 2 interval ditutup.
15. **Konfigurasi produksi aman**: dengan `NODE_ENV=production` server menolak start bila `COOKIE_SECRET` atau `ADMIN_INITIAL_PASSWORD` masih bernilai bawaan; `ROOT_CA_FINGERPRINT` dihitung dari sertifikat nyata; `/metrics` memerlukan autentikasi atau jaringan internal.
16. Jangan membaca, menyalin, atau mencatat isi `data/db.json` milik pengguna ke log/dokumen; `data/` tidak masuk git.

## Aturan keamanan (WAJIB; rincian di `docs/SECURITY.md` dan `docs/SECURITY_PROTOCOL.md`)
17. **Default-tolak**: setiap rute terdaftar di tabel `routeAccess` (`public|device|session:<peran>`); rute baru tanpa entri menggagalkan build. Tidak ada rute CMS tanpa sesi + RBAC + CSRF.
18. **Dilarang**: pendaftaran mandiri, `origin:true` pada CORS, `trustProxy:true` tanpa daftar alamat, `readFileSync`/`join` dengan masukan pengguna tanpa `safeJoin`, ekstensi/nama berkas dari klien pada jalur penyimpanan, `JSON.stringify` ulang untuk verifikasi tanda tangan, token/rahasia plaintext di basis data atau log.
19. Hash sandi Argon2id, MFA TOTP (Admin/Kontributor), sesi persisten dengan idle timeout, pembatasan percobaan login — sesuai SV-03..SV-06.
20. Perintah berdampak (`reset`, `migrate`, `reboot`, `token.rotate`) hanya Admin, memakai amplop bertanda tangan SC-08, dan dicatat audit tahan-ubah.
21. Kunci rilis pembaruan **tidak pernah** berada di server; `/updates/*` mengembalikan `204` sampai SV-18 selesai.
22. **Fase K0 (keamanan kritis) mendahului** semua fitur lain dan sebelum server dipasang di jaringan yang dapat dijangkau pihak selain pengembang.
23. Setiap tugas menambah uji `SEC-T*` terkait; jangan melemahkan uji keamanan.

## Larangan
Jangan melemahkan uji; jangan mengubah kontrak tanpa memperbarui `PROTOCOL_CONTRACT.md` di **kedua** repo dan fixture; jangan menambah dependensi/layanan besar tanpa ADR; jangan mengedit migrasi yang sudah dirilis.

## Gaya kerja (Antigravity)
- Rencana singkat sebelum kode; **satu tugas per PR**; tandai `[x]` di `IMPLEMENTATION_PLAN.md`; keputusan di `DECISIONS.md`.
- Tulis uji lebih dulu (harus gagal), lalu kode, lalu jalankan semua perintah di atas.
- Skema DB lewat migrasi berurutan. OpenAPI dihasilkan dari kode dan diuji kontrak.
- Log terstruktur JSON tanpa rahasia/token/PIN.
- Ragu → `docs/OPEN_QUESTIONS.md`, jangan menebak. Teks UI dan dokumen Indonesia; kode boleh Inggris.
