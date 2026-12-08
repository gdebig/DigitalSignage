#!/usr/bin/env bash
set -euo pipefail

# S1-6: Pemulihan basis data PostgreSQL dari cadangan .sql.gz
# Mendukung mode `docker` (Compose) dan `bare-metal` (psql lokal / DATABASE_URL),
# dengan validasi integritas arsip (`gzip -t`), opsi `--yes`, dan `--dry-run`.

MODE="docker"
ASSUME_YES=0
DRY_RUN=0
BACKUP_FILE=""

usage() {
  cat <<EOF
Penggunaan: $0 [opsi] <path_berkas_cadangan.sql.gz>
  --mode <docker|bare-metal>  Mode pemulihan (default: docker)
  --yes                       Lewati konfirmasi interaktif
  --dry-run                   Validasi arsip & tampilkan perintah tanpa memodifikasi DB
  -h, --help                  Tampilkan bantuan ini
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --yes|-y)
      ASSUME_YES=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Opsi tidak dikenal: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      BACKUP_FILE="$1"
      shift
      ;;
  esac
done

if [ -z "$BACKUP_FILE" ]; then
  usage >&2
  exit 2
fi

if [ "$MODE" != "docker" ] && [ "$MODE" != "bare-metal" ]; then
  echo "Mode tidak valid: '$MODE'. Gunakan 'docker' atau 'bare-metal'." >&2
  exit 2
fi

if [ ! -f "$BACKUP_FILE" ]; then
  echo "Berkas cadangan tidak ditemukan: $BACKUP_FILE" >&2
  exit 1
fi

# Validasi integritas arsip gzip sebelum menyentuh basis data
if ! gzip -t "$BACKUP_FILE" 2>/dev/null; then
  echo "Berkas cadangan rusak (gagal gzip -t): $BACKUP_FILE" >&2
  exit 1
fi

PG_USER="${POSTGRES_USER:-signage}"
PG_DB="${POSTGRES_DB:-signagedb}"

if [ "$ASSUME_YES" -eq 0 ] && [ "$DRY_RUN" -eq 0 ]; then
  echo "PERINGATAN: Pemulihan akan menggantikan data di basis data ${PG_DB}!"
  read -r -p "Lanjutkan? (y/N): " CONFIRM
  if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
    echo "Dibatalkan."
    exit 0
  fi
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] Arsip valid (${BACKUP_FILE}). Mode=${MODE}, DB=${PG_DB}, User=${PG_USER}."
  exit 0
fi

echo "Memulihkan basis data ${PG_DB} dari ${BACKUP_FILE} (mode: ${MODE})..."
if [ "$MODE" = "docker" ]; then
  gunzip -c "$BACKUP_FILE" | docker compose exec -T db psql -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB"
else
  if [ -n "${DATABASE_URL:-}" ]; then
    gunzip -c "$BACKUP_FILE" | psql -v ON_ERROR_STOP=1 "$DATABASE_URL"
  else
    gunzip -c "$BACKUP_FILE" | psql -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB"
  fi
fi

echo "Pemulihan basis data selesai."
