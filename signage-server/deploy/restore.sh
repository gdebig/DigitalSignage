#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "Penggunaan: $0 <path_berkas_cadangan.sql.gz>"
  exit 1
fi

BACKUP_FILE="$1"
if [ ! -f "$BACKUP_FILE" ]; then
  echo "Berkas tidak ditemukan: $BACKUP_FILE"
  exit 1
fi

echo "PERINGATAN: Pemulihan akan menggantikan semua data yang ada di database signagedb!"
read -p "Lanjutkan? (y/N): " -r CONFIRM
if [[ ! $CONFIRM =~ ^[Yy]$ ]]; then
  echo "Dibatalkan."
  exit 0
fi

echo "Memulihkan dari $BACKUP_FILE..."
gunzip -c "$BACKUP_FILE" | docker compose exec -T db psql -U signage -d signagedb

echo "Pemulihan basis data selesai."
