#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
PG_USER="${POSTGRES_USER:-signage}"
PG_DB="${POSTGRES_DB:-signagedb}"
mkdir -p "$BACKUP_DIR"

TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/${PG_DB}_${TIMESTAMP}.sql.gz"

echo "Mencadangkan basis data PostgreSQL (${PG_DB}) ke $BACKUP_FILE..."
docker compose exec -T db pg_dump -U "$PG_USER" -d "$PG_DB" | gzip > "$BACKUP_FILE"
chmod 0600 "$BACKUP_FILE" || true

echo "Pencadangan berhasil! Ukuran: $(du -h "$BACKUP_FILE" | cut -f1)"

# Rotasi backup (simpan 30 hari terakhir)
find "$BACKUP_DIR" -name "${PG_DB}_*.sql.gz" -mtime +30 -delete
