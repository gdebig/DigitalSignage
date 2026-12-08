#!/usr/bin/env bash
set -euo pipefail

# S1-6: Mengekstrak sidik jari SHA-256 (64 hex huruf kecil tanpa titik dua)
# dari sertifikat Root CA Caddy (berkas langsung, bare-metal, atau Docker Compose).

CERT_PATH="${CADDY_ROOT_CERT:-}"
RAW_ONLY=0
WRITE_ENV=""

usage() {
  cat <<EOF
Penggunaan: $0 [opsi]
  --cert <path>       Path langsung ke berkas root.crt Caddy
  --raw               Cetak hanya 64 karakter hex SHA-256 (tanpa teks tambahan)
  --write-env <file>  Tulis/perbarui ROOT_CA_FINGERPRINT=<fp> pada berkas .env
  -h, --help          Tampilkan bantuan ini
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --cert)
      CERT_PATH="${2:-}"
      shift 2
      ;;
    --raw)
      RAW_ONLY=1
      shift
      ;;
    --write-env)
      WRITE_ENV="${2:-}"
      shift 2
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

normalize_fp() {
  sed 's/^.*=//' | tr -d ':\r\n ' | tr '[:upper:]' '[:lower:]'
}

extract_from_file() {
  local file="$1"
  openssl x509 -noout -fingerprint -sha256 -in "$file" | normalize_fp
}

FINGERPRINT=""

if [ -n "$CERT_PATH" ]; then
  if [ ! -f "$CERT_PATH" ]; then
    echo "Berkas sertifikat tidak ditemukan: $CERT_PATH" >&2
    exit 1
  fi
  FINGERPRINT="$(extract_from_file "$CERT_PATH")"
else
  # 1. Coba lokasi standar Caddy bare-metal
  for candidate in \
    "/var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt" \
    "${HOME:-/root}/.local/share/caddy/pki/authorities/local/root.crt"; do
    if [ -r "$candidate" ]; then
      FINGERPRINT="$(extract_from_file "$candidate")"
      break
    fi
  done

  # 2. Coba container Docker Compose `proxy`
  if [ -z "$FINGERPRINT" ] && command -v docker >/dev/null 2>&1; then
    if docker compose ps 2>/dev/null | grep -q proxy; then
      FINGERPRINT="$(
        docker compose exec -T proxy sh -c \
          'openssl x509 -noout -fingerprint -sha256 -in /data/caddy/pki/authorities/local/root.crt 2>/dev/null' \
          | normalize_fp || true
      )"
    fi
  fi
fi

if ! printf '%s' "$FINGERPRINT" | grep -Eq '^[0-9a-f]{64}$'; then
  echo "Gagal mengekstrak sidik jari SHA-256 Root CA Caddy. Pastikan Caddy sudah berjalan atau tentukan --cert <path>." >&2
  exit 1
fi

if [ -n "$WRITE_ENV" ]; then
  if [ -f "$WRITE_ENV" ] && grep -q '^ROOT_CA_FINGERPRINT=' "$WRITE_ENV"; then
    sed -i "s|^ROOT_CA_FINGERPRINT=.*|ROOT_CA_FINGERPRINT=${FINGERPRINT}|" "$WRITE_ENV"
  else
    printf 'ROOT_CA_FINGERPRINT=%s\n' "$FINGERPRINT" >> "$WRITE_ENV"
  fi
fi

if [ "$RAW_ONLY" -eq 1 ]; then
  printf '%s\n' "$FINGERPRINT"
else
  echo "ROOT_CA_FINGERPRINT=${FINGERPRINT}"
fi
