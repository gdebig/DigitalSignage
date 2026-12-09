-- Digital Signage PostgreSQL 16 Migration 0003 (SK1-6 / SV-20)
-- Menambahkan kolom rantai hash tahan-ubah pada tabel audit_log.

ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS prev_hash TEXT;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS entry_hash TEXT;
