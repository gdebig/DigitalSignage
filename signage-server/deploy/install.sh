#!/usr/bin/env bash
set -euo pipefail

# S1-6: Installer Digital Signage Server — mendukung mode `docker` (Compose) dan `bare-metal` (systemd).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE="docker"
DRY_RUN=0
INSTALL_DIR="/opt/signage-server"
DATA_DIR="/var/lib/signage-server"
ENV_FILE=""
SERVICE_USER="signage"

usage() {
  cat <<EOF
Penggunaan: $0 [opsi]
  --mode <docker|bare-metal>   Mode instalasi (default: docker)
  --install-dir <path>         Direktori instalasi bare-metal (default: /opt/signage-server)
  --data-dir <path>            Direktori data bare-metal (default: /var/lib/signage-server)
  --env-file <path>            Path berkas .env target
  --dry-run                    Tampilkan rencana tindakan tanpa mengubah sistem
  -h, --help                   Tampilkan bantuan ini
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="${2:-}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:-}"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Argumen tidak dikenal: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$MODE" != "docker" ] && [ "$MODE" != "bare-metal" ]; then
  echo "Mode tidak valid: '$MODE'. Gunakan 'docker' atau 'bare-metal'." >&2
  exit 2
fi

if [ "$DRY_RUN" -eq 0 ] && [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "Jalankan sebagai root/sudo (atau gunakan --dry-run untuk pratinjau)!" >&2
  exit 1
fi

run_cmd() {
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] $*"
  else
    "$@"
  fi
}

gen_secret() {
  local bytes="${1:-32}"
  openssl rand -hex "$bytes"
}

ensure_env_file() {
  local target_env="$1"
  local default_host="$2"
  local default_storage="$3"

  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] Menyiapkan berkas env 0600 di $target_env (HOST=$default_host, STORAGE_DIR=$default_storage, generate rahasia kuat)"
    return
  fi

  mkdir -p "$(dirname "$target_env")"
  if [ ! -f "$target_env" ]; then
    local cookie_secret pg_pass admin_pass
    cookie_secret="$(gen_secret 32)"
    pg_pass="$(gen_secret 24)"
    admin_pass="Sgn!$(gen_secret 12)"

    umask 077
    cat > "$target_env" <<EOF
PORT=3000
HOST=${default_host}
NODE_ENV=production
POSTGRES_USER=signage
POSTGRES_PASSWORD=${pg_pass}
POSTGRES_DB=signagedb
DATABASE_URL=postgres://signage:${pg_pass}@127.0.0.1:5432/signagedb
STORAGE_DIR=${default_storage}
TRUST_PROXY=127.0.0.1
CMS_ORIGIN=
COOKIE_SECRET=${cookie_secret}
ROOT_CA_FINGERPRINT=
ADMIN_INITIAL_USERNAME=admin
ADMIN_INITIAL_PASSWORD=${admin_pass}
EOF
    chmod 0600 "$target_env"
    echo "Berkas env baru dibuat di $target_env (0600)."
    echo "PENTING: Isi ROOT_CA_FINGERPRINT memakai ./show-ca-fingerprint.sh --write-env $target_env sebelum produksi."
  fi
}

echo "============================================="
echo " Instalasi Digital Signage Server (mode: ${MODE})"
echo "============================================="

if [ "$MODE" = "docker" ]; then
  TARGET_ENV="${ENV_FILE:-${SCRIPT_DIR}/.env}"
  echo "[1/4] Memeriksa dependensi Docker..."
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] Memeriksa/memasang docker & docker compose plugin"
  elif ! command -v docker &>/dev/null; then
    apt-get update
    apt-get install -y ca-certificates curl gnupg
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    chmod a+r /etc/apt/keyrings/docker.gpg
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | tee /etc/apt/sources.list.d/docker.list > /dev/null
    apt-get update
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  fi

  echo "[2/4] Mengonfigurasi UFW Firewall (Port 80 dan 443)..."
  if command -v ufw &>/dev/null; then
    run_cmd ufw allow 80/tcp
    run_cmd ufw allow 443/tcp
    run_cmd ufw reload
  fi

  echo "[3/4] Menyiapkan environment ($TARGET_ENV)..."
  ensure_env_file "$TARGET_ENV" "0.0.0.0" "/app/data"

  echo "[4/4] Memvalidasi & memulai Docker Compose..."
  run_cmd docker compose -f "${SCRIPT_DIR}/compose.yaml" config --quiet
  run_cmd docker compose -f "${SCRIPT_DIR}/compose.yaml" up -d
else
  TARGET_ENV="${ENV_FILE:-/etc/signage/server.env}"
  echo "[1/4] Menyiapkan pengguna sistem & direktori data (${DATA_DIR}, 0700)..."
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] useradd --system --no-create-home --shell /usr/sbin/nologin ${SERVICE_USER}"
    echo "[DRY-RUN] install -d -m 0700 -o ${SERVICE_USER} -g ${SERVICE_USER} ${DATA_DIR}"
  else
    id -u "$SERVICE_USER" &>/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
    install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
    install -d -m 0750 -o root -g "$SERVICE_USER" /etc/signage
  fi

  echo "[2/4] Menyiapkan berkas environment produksi (${TARGET_ENV})..."
  ensure_env_file "$TARGET_ENV" "127.0.0.1" "$DATA_DIR"
  if [ "$DRY_RUN" -eq 0 ]; then
    chown root:"$SERVICE_USER" "$TARGET_ENV"
    chmod 0640 "$TARGET_ENV"
  fi

  echo "[3/4] Memasang unit systemd signage-server.service..."
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY-RUN] install -m 0644 ${SCRIPT_DIR}/signage-server.service /etc/systemd/system/signage-server.service"
    echo "[DRY-RUN] Menyesuaikan WorkingDirectory=${INSTALL_DIR} & ReadWritePaths=${DATA_DIR}"
    echo "[DRY-RUN] systemctl daemon-reload && systemctl enable --now signage-server.service"
  else
    sed \
      -e "s|/opt/signage-server|${INSTALL_DIR}|g" \
      -e "s|/var/lib/signage-server|${DATA_DIR}|g" \
      -e "s|/etc/signage/server.env|${TARGET_ENV}|g" \
      "${SCRIPT_DIR}/signage-server.service" > /etc/systemd/system/signage-server.service
    chmod 0644 /etc/systemd/system/signage-server.service
    systemctl daemon-reload
    systemctl enable --now signage-server.service
  fi

  echo "[4/4] Instalasi bare-metal selesai (signage-server.service aktif)."
fi

echo "Untuk mengekstrak sidik jari Root CA Caddy: ${SCRIPT_DIR}/show-ca-fingerprint.sh --write-env ${TARGET_ENV}"
