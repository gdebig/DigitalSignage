# Keputusan Arsitektur & Implementasi (ADR) — signage-server

## DEC-001: Model Penyimpanan State & Adaptor Ganda *(tetap; dijabarkan DEC-004)*
Antarmuka repositori terpusat; skema PostgreSQL 16 (`schema.sql`) untuk Docker Compose; implementasi memory/JSON untuk uji cepat.

## DEC-002: Format Tanda Tangan REST & Verifikasi Kriptografi *(tetap)*
IEEE P1363 (r||s, 64 byte base64url); konversi di `packages/protocol/src/crypto.ts`.

## DEC-003: SPA Admin CMS *(tetap)*
React 18 + Vite + TypeScript di `apps/cms`, build statis `dist/`.

## DEC-004: `Repository` dua implementasi; PostgreSQL standar produksi — DISETUJUI 2026-12-01
- **Konteks**: Audit menunjukkan PostgreSQL belum dipakai kode (S-01) sementara compose menyediakannya; keputusan produk: PostgreSQL standar untuk > ±20 layar.
- **Keputusan**: `Repository` (antarmuka) → `PgRepository` (produksi) dan `JsonRepository` (dev/instalasi kecil, atomik + `.bak` + debounce). Pemilihan lewat `DATABASE_URL`. Server tidak keluar bila PG belum siap (coba ulang dengan backoff; `/healthz` 503 `database:'down'`). Seluruh entitas termasuk `events`, `proofOfPlay`, `sessions`, `pendingCommands`, `nonces` disimpan di PG.

## DEC-005: Satu penulis state — DISETUJUI
Worker tidak membuat `Database` mandiri untuk `db.json`. Pengecekan offline hanya di `RealtimeService`. Pada mode Pg, worker boleh menulis lewat transaksi.

## DEC-006: Galat autentikasi mesin-terbaca — DISETUJUI
401/409 berisi `code` dan `server_time` (kontrak §3). Node bergantung pada ini untuk tidak menghapus identitas (kontrak §10).

## DEC-007: Koneksi WS tunggal per perangkat + liveness — DISETUJUI
`hello` baru menutup soket lama (kode 4000), penutupan soket lama tidak menyentuh entri baru, `pong` diperiksa. `welcome.heartbeat_s` dari kebijakan layar. `hello` divalidasi `ts` dan nonce.

## DEC-008: Konfigurasi produksi aman dan bare-metal systemd — DISETUJUI
Penolakan start bila nilai bawaan rahasia dipakai di produksi; `signage-server.service`; sidik jari CA dihitung nyata.

## DEC-009: Keamanan default-tolak, RBAC, pendaftaran mandiri dihapus — DISETUJUI 2026-12-02
Audit keamanan (SF-01..SF-16) menunjukkan rute CMS tanpa autentikasi. Seluruh rute wajib terdaftar di `routeAccess`; akun hanya dibuat Admin; CSRF, CORS, `trustProxy` diperketat. Fase K0 mendahului semua fitur.

## DEC-010: Protokol keamanan v1.2 — DISETUJUI
Tanda tangan v2 (byte mentah, query, device id), nonce 10 menit, `serial` manifest, amplop perintah beraudiens, token ter-hash, verifikasi sidik jari pairing. v1 diterima sampai tanggal penghentian (ditetapkan saat SK1-3 selesai dan dicatat di sini).

## DEC-011: Umpan update dinonaktifkan sampai bertanda tangan luring — DISETUJUI
`/updates/*` → 204. Kunci rilis tidak pernah di server (SV-18).
