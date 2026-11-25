# Keputusan Arsitektur & Implementasi (ADR) — signage-server

## DEC-001: Model Penyimpanan State & Adaptor Ganda
- **Konteks**: SDD Server menetapkan PostgreSQL 16 sebagai satu-satunya penyimpanan persisten di Docker Compose, namun uji otomatis dan lingkungan mandiri tanpa kontainer membutuhkan kecepatan tinggi dan isolasi tanpa dependensi luar.
- **Keputusan**: Mengimplementasikan antarmuka repositori terpusat di `apps/server/src/db/` dengan skema DDL PostgreSQL 16 lengkap (`schema.sql`) untuk Docker Compose, didampingi implementasi repositori memory/cache untuk eksekusi vitest berkecepatan tinggi (<1,5 detik).

## DEC-002: Format Tanda Tangan REST & Verifikasi Kriptografi
- **Konteks**: Sesuai `PROTOCOL_CONTRACT.md` §3, seluruh permintaan REST dari node `/api/v1/player/*` harus ditandatangani menggunakan format IEEE P1363 (r||s, 64-byte base64url) agar konsisten antara WebCrypto, Rust (`p256`), dan Kotlin.
- **Keputusan**: Menggunakan konversi DER <-> IEEE P1363 di `packages/protocol/src/crypto.ts` sehingga pustaka `node:crypto` dapat memvalidasi dan menandatangani secara transparan dan deterministik.

## DEC-003: SPA Admin CMS
- **Konteks**: Dibutuhkan antarmuka web bagi Admin, Kontributor, dan Teknisi untuk mengelola layar, memasangkan node dengan kode/QR, mengunggah aset media, memantau audit log, dan melihat fingerprint Root CA internal.
- **Keputusan**: Dibangun menggunakan React 18 + Vite + TypeScript di `apps/cms` yang di-compile ke static build `dist/` dan disajikan melalui proxy Caddy dan Fastify.
