#!/usr/bin/env bash
# N0-5 / N0-7 / Lampiran B / SDD §10.6 & §10.12
# Kiosk launcher tahan-banting untuk Digital Signage Node (Linux X11 / Wayland).
set -uo pipefail

# Muat variabel lingkungan opsional bila tersedia
if [[ -r /etc/signage/node.env ]]; then
  # shellcheck disable=SC1091
  source /etc/signage/node.env
fi

URL="${SIGNAGE_PLAYER_URL:-http://127.0.0.1:5174/}"
HEALTH_URL="${URL%/}/__health"
STATE_DIR="${SIGNAGE_STATE_DIR:-/var/lib/signage}"
PROFILE="${SIGNAGE_PROFILE_DIR:-${STATE_DIR}/chromium-profile}"
CACHE_DIR="${SIGNAGE_CACHE_DIR:-/dev/shm/chromium-cache}"
REBOOT_STAMP_FILE="${STATE_DIR}/last-kiosk-reboot.ts"
REBOOT_GUARD_SECONDS=600 # Maksimal 1 reboot terkendali per 10 menit
RESTART_SERVICE_THRESHOLD=3
REBOOT_THRESHOLD=5
RELAUNCH_SLEEP="${SIGNAGE_RELAUNCH_SLEEP:-2}"

STOP_REQUESTED=0
BROWSER_PID=""

handle_stop_signal() {
  STOP_REQUESTED=1
  if [[ -n "$BROWSER_PID" ]] && kill -0 "$BROWSER_PID" 2>/dev/null; then
    kill -TERM "$BROWSER_PID" 2>/dev/null || true
    local i
    for i in 1 2 3 4 5 6; do
      kill -0 "$BROWSER_PID" 2>/dev/null || break
      sleep 0.5
    done
    if kill -0 "$BROWSER_PID" 2>/dev/null; then
      kill -KILL "$BROWSER_PID" 2>/dev/null || true
    fi
    wait "$BROWSER_PID" 2>/dev/null || true
  fi
  exit 0
}

# Keluar dari gelung HANYA lewat SIGTERM / SIGINT
trap handle_stop_signal SIGTERM SIGINT

mkdir -p "${PROFILE}/Default" "$CACHE_DIR" 2>/dev/null || true

# Matikan blanking & DPMS pada X11 (abaikan bila berjalan di Wayland/labwc)
if command -v xset >/dev/null 2>&1; then
  xset s off -dpms s noblank 2>/dev/null || true
fi

# Tunggu layanan player LOKAL siap (bukan server jauh): cek /__health lalu cadangan /, maks 120 dtk
wait_for_local_player() {
  local attempt
  for attempt in $(seq 1 120); do
    if [[ "$STOP_REQUESTED" -eq 1 ]]; then
      exit 0
    fi
    if curl -fsS --max-time 2 -o /dev/null "$HEALTH_URL" 2>/dev/null || \
       curl -fsS --max-time 2 -o /dev/null "$URL" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 0
}

find_browser() {
  if [[ -n "${SIGNAGE_BROWSER_BIN:-}" && -x "${SIGNAGE_BROWSER_BIN}" ]]; then
    printf '%s\n' "${SIGNAGE_BROWSER_BIN}"
    return 0
  fi
  local candidate
  for candidate in chromium-browser chromium google-chrome-stable google-chrome; do
    if command -v "$candidate" >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

clean_chromium_profile() {
  # Bersihkan jejak shutdown tidak normal (mati listrik / kill -9)
  rm -f "${PROFILE}"/Singleton* 2>/dev/null || true
  local prefs="${PROFILE}/Default/Preferences"
  if [[ -f "$prefs" ]]; then
    sed -i -E \
      -e 's/"exited_cleanly"[[:space:]]*:[[:space:]]*false/"exited_cleanly":true/g' \
      -e 's/"exit_type"[[:space:]]*:[[:space:]]*"Crashed"/"exit_type":"Normal"/g' \
      "$prefs" 2>/dev/null || true
  fi
}

maybe_controlled_reboot() {
  local now_sec last_reboot_sec elapsed
  now_sec="$(date +%s)"
  last_reboot_sec=0
  if [[ -r "$REBOOT_STAMP_FILE" ]]; then
    last_reboot_sec="$(tr -dc '0-9' < "$REBOOT_STAMP_FILE" || echo 0)"
    [[ -n "$last_reboot_sec" ]] || last_reboot_sec=0
  fi
  elapsed=$((now_sec - last_reboot_sec))
  if [[ "$elapsed" -ge "$REBOOT_GUARD_SECONDS" ]]; then
    mkdir -p "$STATE_DIR" 2>/dev/null || true
    printf '%s\n' "$now_sec" > "$REBOOT_STAMP_FILE" 2>/dev/null || true
    sudo -n systemctl reboot 2>/dev/null || true
  fi
}

wait_for_local_player

BROWSER="$(find_browser || true)"
if [[ -z "$BROWSER" ]]; then
  echo "[signage-kiosk] ERROR: Tidak menemukan binary Chromium/Chrome." >&2
  exit 1
fi

CONSECUTIVE_FAILURES=0

while [[ "$STOP_REQUESTED" -eq 0 ]]; do
  clean_chromium_profile
  START_TS="$(date +%s)"

  "$BROWSER" \
    --kiosk \
    --noerrdialogs \
    --disable-infobars \
    --no-first-run \
    --disable-session-crashed-bubble \
    --disable-pinch \
    --overscroll-history-navigation=0 \
    --disable-features=Translate,InfobarForExtensionInstall \
    --autoplay-policy=no-user-gesture-required \
    --check-for-update-interval=31536000 \
    --password-store=basic \
    --user-data-dir="$PROFILE" \
    --disk-cache-dir="$CACHE_DIR" \
    --disk-cache-size=268435456 \
    "$URL" &
  BROWSER_PID=$!

  EXIT_CODE=0
  wait "$BROWSER_PID" || EXIT_CODE=$?
  BROWSER_PID=""

  if [[ "$STOP_REQUESTED" -eq 1 ]]; then
    break
  fi

  END_TS="$(date +%s)"
  RUNTIME_SEC=$((END_TS - START_TS))

  if [[ "$RUNTIME_SEC" -ge 60 ]]; then
    CONSECUTIVE_FAILURES=0
  else
    CONSECUTIVE_FAILURES=$((CONSECUTIVE_FAILURES + 1))
  fi

  if [[ "$CONSECUTIVE_FAILURES" -eq "$RESTART_SERVICE_THRESHOLD" ]]; then
    sudo -n systemctl restart signage-node 2>/dev/null || true
    wait_for_local_player
  elif [[ "$CONSECUTIVE_FAILURES" -ge "$REBOOT_THRESHOLD" ]]; then
    maybe_controlled_reboot
    CONSECUTIVE_FAILURES=0
  fi

  sleep "$RELAUNCH_SLEEP"
done
