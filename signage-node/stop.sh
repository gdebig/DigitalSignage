#!/usr/bin/env bash
set -euo pipefail

echo "=== Menghentikan Digital Signage Node ==="

# 1. Hentikan dev server Web Player / Vite jika berjalan
if pgrep -f "vite --port 5174" > /dev/null; then
  echo "Menghentikan Web Player (port 5174)..."
  pkill -f "vite --port 5174" || true
fi

# 2. Hentikan server simulator jika berjalan
if pgrep -f "server-sim/dist/index.js" > /dev/null; then
  echo "Menghentikan Server Simulator..."
  pkill -f "server-sim/dist/index.js" || true
fi

# 3. Hentikan desktop shell jika berjalan
if pgrep -f "signage-node" > /dev/null; then
  echo "Menghentikan Desktop Shell..."
  pkill -f "signage-node" || true
fi

echo "Digital Signage Node telah dihentikan."
