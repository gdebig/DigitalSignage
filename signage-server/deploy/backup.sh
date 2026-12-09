#!/usr/bin/env bash
set -euo pipefail

# SK1-8 / SV-16: Pencadangan basis data PostgreSQL terkompresi (.sql.gz) dan terenkripsi
# (AES-256-CBC PBKDF2 600k iterasi -> .sql.gz.enc + .sha256, izin 0600).

MODE="docker"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
PG_USER="${POSTGRES_USER:-signage}"
PG_DB="${POSTGRES_DB:-signagedb}"
ENCRYPT_KEY_FILE="${BACKUP_ENCRYPTION_KEY_FILE:-}"
INPUT_FILE=""

usage() {
  cat <<EOF
Penggunaan: $0 [opsi]
  --mode <docker|bare-metal>      Mode pg_dump (default: docker)
  --backup-dir <dir>              Direktori tujuan cadangan (default: ./backups)
  --encrypt-key-file <path>       Enkripsi cadangan dengan kunci berkas (AES-256 PBKDF2)
  --input-file <path.sql>         Sumber SQL lokal (untuk uji/offline)
  -h, --help                      Tampilkan bantuan ini
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --backup-dir)
      BACKUP_DIR="${2:-}"
      shift 2
      ;;
    --encrypt-key-file)
      ENCRYPT_KEY_FILE="${2:-}"
      shift 2
      ;;
    --input-file)
      INPUT_FILE="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Opsi tidak dikenal: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

umask 077
mkdir -p "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR" || true

TIMESTAMP=$(date +%Y%m%d_%H%M%S)
GZ_FILE="$BACKUP_DIR/${PG_DB}_${TIMESTAMP}.sql.gz"

dump_stream() {
  if [ -n "$INPUT_FILE" ]; then
    cat "$INPUT_FILE"
  elif [ "$MODE" = "docker" ]; then
    docker compose exec -T db pg_dump -U "$PG_USER" -d "$PG_DB"
  else
    if [ -n "${DATABASE_URL:-}" ]; then
      pg_dump "$DATABASE_URL"
    else
      pg_dump -U "$PG_USER" -d "$PG_DB"
    fi
  fi
}

if [ -n "$ENCRYPT_KEY_FILE" ]; then
  if [ ! -f "$ENCRYPT_KEY_FILE" ]; then
    echo "Berkas kunci enkripsi tidak ditemukan: $ENCRYPT_KEY_FILE" >&2
    exit 1
  fi
  ENC_FILE="${GZ_FILE}.enc"
  echo "Mencadangkan & mengenkripsi basis data PostgreSQL (${PG_DB}) ke $ENC_FILE..."
  dump_stream | gzip -c | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "file:${ENCRYPT_KEY_FILE}" -out "$ENC_FILE"
  chmod 0600 "$ENC_FILE"
  sha256sum "$ENC_FILE" > "${ENC_FILE}.sha256"
  chmod 0600 "${ENC_FILE}.sha256"
  echo "Pencadangan terenkripsi berhasil: $ENC_FILE"
else
  echo "Mencadangkan basis data PostgreSQL (${PG_DB}) ke $GZ_FILE..."
  dump_stream | gzip -c > "$GZ_FILE"
  chmod 0600 "$GZ_FILE"
  sha256sum "$GZ_FILE" > "${GZ_FILE}.sha256"
  chmod 0600 "${GZ_FILE}.sha256"
  echo "Pencadangan berhasil: $GZ_FILE"
fi

# Rotasi backup (simpan 30 hari terakhir)
find "$BACKUP_DIR" -maxdepth 1 \( -name "${PG_DB}_*.sql.gz" -o -name "${PG_DB}_*.sql.gz.enc" -o -name "${PG_DB}_*.sha256" \) -mtime +30 -delete 2>/dev/null || true
