#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

echo "=== Memulai Digital Signage Node (Web Player Shell) ==="
pnpm --filter @signage/web dev
