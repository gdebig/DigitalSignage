#!/usr/bin/env bash
set -euo pipefail

echo "Mengekstrak sidik jari SHA-256 Root CA dari container Caddy..."
if docker compose ps | grep -q proxy; then
  FINGERPRINT=$(docker compose exec -T proxy caddy trust 2>&1 | grep -i "root" || true)
  # Extract directly from caddy volume root cert
  docker compose exec -T proxy sh -c 'openssl x509 -noout -fingerprint -sha256 -in /data/caddy/pki/authorities/local/root.crt 2>/dev/null' | sed 's/SHA256 Fingerprint=//' || echo "Cert not yet generated. Start containers first."
else
  echo "Layanan proxy Caddy belum berjalan. Jalankan 'docker compose up -d' terlebih dahulu."
fi
