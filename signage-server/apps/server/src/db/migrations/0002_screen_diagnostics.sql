-- Digital Signage PostgreSQL 16 Migration 0002 (S1-8)
-- Menambahkan kolom telemetri & diagnosis perangkat pada tabel screens.

ALTER TABLE screens ADD COLUMN IF NOT EXISTS diagnostics JSONB;
