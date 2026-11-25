#!/usr/bin/env bash
set -euo pipefail

echo "=== Menghentikan Digital Signage Server ==="

# 1. Hentikan proses node backend jika berjalan di background
if pgrep -f "node apps/server/dist/index.js" > /dev/null; then
  echo "Menghentikan proses node apps/server..."
  pkill -f "node apps/server/dist/index.js" || true
fi

# 2. Hentikan container Docker Compose jika sedang berjalan
if command -v docker &>/dev/null && [ -f deploy/compose.yaml ]; then
  if docker compose -f deploy/compose.yaml ps -q 2>/dev/null | grep -q .; then
    echo "Menghentikan container Docker Compose..."
    docker compose -f deploy/compose.yaml down
  fi
fi

echo "Digital Signage Server telah dihentikan."
