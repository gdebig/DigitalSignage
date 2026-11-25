#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p "$BACKUP_DIR"

TIMESTAMP=$(date +%Y%m%d_%H%M%S)
BACKUP_FILE="$BACKUP_DIR/signagedb_$TIMESTAMP.sql.gz"

echo "Mencadangkan basis data PostgreSQL ke $BACKUP_FILE..."
docker compose exec -T db pg_dump -U signage -d signagedb | gzip > "$BACKUP_FILE"

echo "Pencadangan berhasil! Ukuran: $(du -h "$BACKUP_FILE" | cut -f1)"

# Rotasi backup (simpan 30 hari terakhir)
find "$BACKUP_DIR" -name "signagedb_*.sql.gz" -mtime +30 -delete
