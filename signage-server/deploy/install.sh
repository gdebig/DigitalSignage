#!/usr/bin/env bash
set -euo pipefail

echo "============================================="
echo " Instalasi Digital Signage Server (On-Premise)"
echo "============================================="

if [ "$EUID" -ne 0 ]; then
  echo "Jalankan sebagai root/sudo!"
  exit 1
fi

echo "[1/4] Memeriksa dependensi Docker..."
if ! command -v docker &>/dev/null; then
  echo "Memasang Docker & Docker Compose..."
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
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw reload || true
fi

echo "[3/4] Menyiapkan environment..."
if [ ! -f .env ]; then
  cp .env.example .env
  COOKIE_SECRET=$(head -c 32 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 32)
  sed -i "s|change-this-to-a-secure-random-32-chars-string-in-production|$COOKIE_SECRET|" .env
fi

echo "[4/4] Memulai container Docker Compose..."
docker compose up -d

echo ""
echo "Instalasi selesai!"
echo "CMS dapat diakses melalui: https://<IP_SERVER>/"
echo "Untuk melihat sidik jari Root CA: ./show-ca-fingerprint.sh"
