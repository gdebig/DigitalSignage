-- SK1-6 / SV-20: Peran aplikasi PostgreSQL append-only untuk audit_log (tanpa UPDATE/DELETE/TRUNCATE)
-- Jalankan sebagai superuser postgres saat provisioning basis data produksi.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signage_app') THEN
    CREATE ROLE signage_app LOGIN;
  END IF;
END
$$;

REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_log FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_log FROM signage_app;
GRANT SELECT, INSERT ON TABLE audit_log TO signage_app;

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'SV-20: audit_log is append-only; UPDATE and DELETE are forbidden';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_log_append_only ON audit_log;
CREATE TRIGGER trg_audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();
