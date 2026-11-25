#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

echo "Menghentikan layanan Docker Compose Signage Server..."
docker compose down
echo "Layanan Caddy, App, Worker, dan Database PostgreSQL telah dihentikan."
