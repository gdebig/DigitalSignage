#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

echo "=== Memulai Digital Signage Server (Development / Standalone) ==="
node apps/server/dist/index.js
