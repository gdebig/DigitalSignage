# AGENTS.md — signage-server

Instruksi untuk agen pengembang (Antigravity). Baca berkas ini lebih dulu, lalu `docs/`.
Sumber kebenaran: SDD Server dan SDD Node (ringkasan di `docs/`). Bila ada konflik, `docs/PROTOCOL_CONTRACT.md` menang untuk antarmuka node; SDD menang untuk lainnya.

## Tujuan
Server digital signage on-premise (Ubuntu Server LTS, Docker Compose) untuk satu organisasi, satu LAN, 10–15 layar. CMS web + API + realtime + pembuatan manifest bertanda tangan. Server tidak pernah membuka koneksi ke node.

## Dokumen yang harus dibaca
| Berkas | Isi |
|---|---|
| `docs/PRD.md` | Kebutuhan dan kriteria penerimaan |
| `docs/ARCHITECTURE.md` | Komponen, data, modul, keamanan |
| `docs/PROTOCOL_CONTRACT.md` | Kontrak dengan node (identik dengan repo node) |
| `docs/IMPLEMENTATION_PLAN.md` | Tahapan dan daftar tugas (kerjakan berurutan) |
| `docs/TESTING.md` | Strategi uji dan verifikasi; definisi "selesai" |

## Stack (jangan diganti tanpa persetujuan)
Node.js 22 LTS + TypeScript (strict), monorepo pnpm. Fastify untuk HTTP, `ws` untuk WebSocket, SSE manual. PostgreSQL 16 sebagai SATU-SATUNYA penyimpanan state (antrean `pg-boss`, `LISTEN/NOTIFY`, tabel nonce dan sesi). Caddy sebagai reverse proxy + CA internal. FFmpeg (CPU), `clamscan` sesuai permintaan, Playwright dan LibreOffice hanya saat tugas. CMS: SPA (React + Vite + TypeScript). Docker Compose. Uji: Vitest, Playwright, k6. Tanpa Redis, tanpa MediaMTX (profil ringan, SDD Server 2.1).

## Struktur repo
```
apps/server        # proses `app` (api + realtime digabung), `worker`
apps/cms           # SPA admin
packages/protocol  # tipe + JSON Schema kontrak (dibagi dengan repo node)
packages/engine    # resolusi playlist/RRULE (bersama node; sumber di repo node, dipakai via paket)
deploy/            # compose.yaml, Caddyfile, .env.example, skrip instal/backup
docs/
```

## Perintah
`pnpm i` · `pnpm dev` · `pnpm lint` · `pnpm typecheck` · `pnpm test` · `pnpm test:contract` · `pnpm test:e2e` · `pnpm build` · `docker compose up -d`.
Sebelum menyatakan tugas selesai: `lint`, `typecheck`, `test`, `test:contract` harus hijau.

## Aturan keras (SEC / keputusan inti)
1. Hanya port 443 (dan 80 redirect) terbuka dari proxy; db tidak pernah terbuka ke luar jaringan Docker.
2. Server TIDAK memulai koneksi ke node. Perintah/perubahan dikirim lewat koneksi yang dibuka node.
3. Manifest dan pesan perintah ditandatangani ES256 atas JSON kanonik RFC 8785. Kunci tidak pernah ditulis di image atau di git.
4. Permintaan `/api/v1/player/*` wajib lolos verifikasi tanda tangan perangkat + nonce anti-replay (±5 menit).
5. Kata sandi hash Argon2id; MFA TOTP wajib untuk Admin; cookie HttpOnly/Secure/SameSite=Strict; CSRF pada mutasi.
6. Tidak ada SMTP, SSO, MDM, atau produk berbayar/proprietary. Semua pembuatan akun dan reset sandi oleh Admin. Jangan menyebut nama produk pembanding di kode/dokumen.
7. Semua parameter bersama memakai nilai di `PROTOCOL_CONTRACT.md` §2; jangan hardcode ulang di banyak tempat (satu modul `constants`).
8. Worker snapshot web berjalan dengan egress terbatas dan menolak alamat privat/link-local/metadata (anti-SSRF).
9. Tidak ada transcoding bila berkas sudah kompatibel. Satu pekerjaan transcoding sekaligus, prioritas rendah. Rendisi dasar H.264 + AAC stereo; HEVC apa adanya hanya bila layar melaporkan dukungan; trek audio selalu dipertahankan.
10. Anggaran penyimpanan 80 GB total (OS+Docker ~20, media ~25, log ~8, DB ~3, backup ~3, transcode ~8, cadangan ~13). Retensi: bukti tayang rinci 180 hari, audit 36 bulan, ringkasan harian 36 bulan; pembersihan harian.
11. Target RAM idle < ~1,5 GB dengan 15 layar tersambung (ukur, jangan asumsikan).

## Gaya kerja
- Kerjakan satu tugas dari `IMPLEMENTATION_PLAN.md` per commit/PR; tandai `[x]` di berkas itu dan catat keputusan di `docs/DECISIONS.md`.
- Tulis uji bersama kode. Jangan melemahkan uji agar lulus.
- Skema DB lewat migrasi (berurutan, tidak diedit setelah rilis). Skema OpenAPI dihasilkan dari kode dan diuji kontrak.
- Log terstruktur JSON; jangan mencatat rahasia, token, atau PIN.
- Jika SDD ambigu atau bertentangan dengan kode, JANGAN menebak: tulis pertanyaan di `docs/OPEN_QUESTIONS.md` dan lanjutkan tugas lain.
- Bahasa: kode dan komentar teknis boleh Inggris; teks UI dan dokumen Indonesia.
