#!/usr/bin/env bash
# N0-5 / SDD §10.11 & §10.12
# Skrip instalasi autostart idempoten untuk Digital Signage Node pada Linux (x86 / Raspberry Pi OS).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SIGNAGE_USER="signage"
SIGNAGE_UI_USER="signage-ui"
OPT_DIR="/opt/signage"
BIN_DIR="${OPT_DIR}/bin"
STATE_DIR="/var/lib/signage"
ETC_DIR="/etc/signage"
ENV_FILE="${ETC_DIR}/node.env"
SERVICE_DEST="/etc/systemd/system/signage-node.service"

DRY_RUN=0
ENABLE_HARDEN=0
SECURE_CONNECTION=0
SERVER_URL=""
CA_FINGERPRINT=""
DATA_PARTITION=""
ENABLE_OVERLAY=0

usage() {
  cat <<'EOF'
Penggunaan: install-autostart.sh [opsi]

Opsi:
  --server-url <url>             URL server CMS (http:// atau https://; wajib https:// jika --secure-connection 1)
  --ca-fingerprint <64-hex>      Sidik jari SHA-256 Root CA server (wajib jika https://, opsional jika http://)
  --secure-connection <0|1>      Wajibkan HTTPS + CA pinning (default: 0 untuk LAN HTTP)
  --data-partition <device>      Pasang partisi data persisten SIGNAGE_DATA ke /var/lib/signage
  --harden                       Terapkan pengerasan OS penuh (ND-01/02/03/07/09/13: signage-ui, polkit, nftables, usbguard, Chromium policy, VT lock, ctrl-alt-del mask)
  --overlay                      Aktifkan root read-only (overlayfs) sebagai langkah TERAKHIR (profil A)
  --dry-run                      Simulasikan seluruh langkah tanpa mengubah sistem
  -h, --help                     Tampilkan bantuan ini
EOF
}

log() {
  printf '[install-autostart] %s\n' "$*"
}

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] %s\n' "$*"
    return 0
  fi
  "$@"
}

validate_inputs() {
  if [[ "$SECURE_CONNECTION" != "0" && "$SECURE_CONNECTION" != "1" ]]; then
    echo "[install-autostart] ERROR: --secure-connection wajib bernilai 0 atau 1 (diterima: ${SECURE_CONNECTION})" >&2
    exit 1
  fi
  if [[ -n "$SERVER_URL" ]]; then
    if [[ "$SECURE_CONNECTION" -eq 1 ]]; then
      if [[ ! "$SERVER_URL" =~ ^https://[^[:space:]]+$ ]]; then
        echo "[install-autostart] ERROR: --server-url wajib menggunakan skema https:// saat --secure-connection 1 (diterima: ${SERVER_URL})" >&2
        exit 1
      fi
    else
      if [[ ! "$SERVER_URL" =~ ^https?://[^[:space:]]+$ ]]; then
        echo "[install-autostart] ERROR: --server-url wajib mencantumkan skema http:// atau https:// (diterima: ${SERVER_URL})" >&2
        exit 1
      fi
    fi
  fi
  if [[ -n "$CA_FINGERPRINT" ]]; then
    if [[ ! "$CA_FINGERPRINT" =~ ^[0-9a-fA-F]{64}$ ]]; then
      echo "[install-autostart] ERROR: --ca-fingerprint wajib 64 karakter heksadesimal SHA-256." >&2
      exit 1
    fi
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --server-url)
      SERVER_URL="${2:-}"
      shift 2
      ;;
    --server-url=*)
      SERVER_URL="${1#--server-url=}"
      shift
      ;;
    --ca-fingerprint)
      CA_FINGERPRINT="${2:-}"
      shift 2
      ;;
    --ca-fingerprint=*)
      CA_FINGERPRINT="${1#--ca-fingerprint=}"
      shift
      ;;
    --data-partition)
      DATA_PARTITION="${2:-}"
      shift 2
      ;;
    --data-partition=*)
      DATA_PARTITION="${1#--data-partition=}"
      shift
      ;;
    --harden)
      ENABLE_HARDEN=1
      shift
      ;;
    --secure-connection)
      SECURE_CONNECTION="${2:-}"
      shift 2
      ;;
    --secure-connection=*)
      SECURE_CONNECTION="${1#--secure-connection=}"
      shift
      ;;
    --overlay)
      ENABLE_OVERLAY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[install-autostart] ERROR: Opsi tidak dikenal: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

validate_inputs

if [[ "$DRY_RUN" -eq 0 && "$(id -u)" -ne 0 ]]; then
  echo "[install-autostart] ERROR: Jalankan sebagai root (sudo) atau gunakan --dry-run." >&2
  exit 1
fi

log "1. Memasang paket prasyarat (chromium, curl, chrony, fake-hwclock, x11-xserver-utils, cec-utils, ddcutil)..."
if command -v apt-get >/dev/null 2>&1 || [[ "$DRY_RUN" -eq 1 ]]; then
  run_cmd apt-get update -y
  run_cmd apt-get install -y curl chrony fake-hwclock x11-xserver-utils cec-utils ddcutil sudo
  if [[ "$DRY_RUN" -eq 1 ]]; then
    run_cmd apt-get install -y chromium
  else
    apt-get install -y chromium 2>/dev/null || apt-get install -y chromium-browser
  fi
fi

log "2. Membuat user sistem '${SIGNAGE_USER}' secara idempoten..."
if ! id -u "$SIGNAGE_USER" >/dev/null 2>&1; then
  run_cmd useradd --create-home --shell /bin/bash --groups video,audio,render "$SIGNAGE_USER"
else
  log "User '${SIGNAGE_USER}' sudah ada — dilewati."
fi

log "3. Menyiapkan direktori ${OPT_DIR}, ${STATE_DIR}, dan ${ETC_DIR}..."
run_cmd mkdir -p "$OPT_DIR" "$BIN_DIR" "$STATE_DIR" "${STATE_DIR}/chromium-profile" "$ETC_DIR"
run_cmd chown -R "${SIGNAGE_USER}:${SIGNAGE_USER}" "$OPT_DIR" "$STATE_DIR"
run_cmd chmod 0700 "$STATE_DIR"
run_cmd chmod 0750 "$ETC_DIR"

if [[ -n "$DATA_PARTITION" ]]; then
  log "4. Menyiapkan partisi data persisten SIGNAGE_DATA (${DATA_PARTITION} -> ${STATE_DIR})..."
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] Konfigurasi mount SIGNAGE_DATA (%s) ke %s di /etc/fstab\n' "$DATA_PARTITION" "$STATE_DIR"
  else
    if ! grep -q " ${STATE_DIR} " /etc/fstab; then
      printf '%s %s ext4 defaults,noatime,nofail 0 2\n' "$DATA_PARTITION" "$STATE_DIR" >> /etc/fstab
    fi
    mountpoint -q "$STATE_DIR" || mount "$STATE_DIR"
    chown -R "${SIGNAGE_USER}:${SIGNAGE_USER}" "$STATE_DIR"
    chmod 0700 "$STATE_DIR"
  fi
fi

log "5. Menyiapkan berkas konfigurasi ${ENV_FILE}..."
if [[ ! -f "$ENV_FILE" ]]; then
  run_cmd install -m 0640 -o root -g "$SIGNAGE_USER" "${SCRIPT_DIR}/node.env.example" "$ENV_FILE"
fi
if [[ "$DRY_RUN" -eq 1 ]]; then
  printf '[DRY-RUN] Set SECURE_CONNECTION=%s di %s\n' "$SECURE_CONNECTION" "$ENV_FILE"
else
  if grep -q '^SECURE_CONNECTION=' "$ENV_FILE"; then
    sed -i "s|^SECURE_CONNECTION=.*|SECURE_CONNECTION=${SECURE_CONNECTION}|" "$ENV_FILE"
  else
    printf 'SECURE_CONNECTION=%s\n' "$SECURE_CONNECTION" >> "$ENV_FILE"
  fi
fi
if [[ -n "$SERVER_URL" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] Set SERVER_URL=%s di %s\n' "$SERVER_URL" "$ENV_FILE"
  else
    sed -i "s|^SERVER_URL=.*|SERVER_URL=${SERVER_URL}|" "$ENV_FILE"
  fi
fi
if [[ -n "$CA_FINGERPRINT" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] Set CA_FINGERPRINT=%s di %s\n' "$CA_FINGERPRINT" "$ENV_FILE"
  else
    sed -i "s|^CA_FINGERPRINT=.*|CA_FINGERPRINT=${CA_FINGERPRINT}|" "$ENV_FILE"
  fi
fi

log "6. Memasang signage-kiosk.sh, signage-maintenance, fallback.html, dan unit signage-node.service..."
run_cmd install -m 0755 -o "$SIGNAGE_USER" -g "$SIGNAGE_USER" "${SCRIPT_DIR}/signage-kiosk.sh" "${BIN_DIR}/signage-kiosk.sh"
run_cmd install -m 0755 -o root -g root "${SCRIPT_DIR}/signage-maintenance" "${BIN_DIR}/signage-maintenance"
run_cmd install -m 0755 -o root -g root "${SCRIPT_DIR}/signage-maintenance" "/usr/local/sbin/signage-maintenance"
run_cmd install -m 0644 -o "$SIGNAGE_USER" -g "$SIGNAGE_USER" "${SCRIPT_DIR}/fallback.html" "${OPT_DIR}/fallback.html"
run_cmd install -m 0644 -o root -g root "${SCRIPT_DIR}/signage-node.service" "$SERVICE_DEST"

log "7. Mengaktifkan chrony, fake-hwclock, dan signage-node.service..."
run_cmd systemctl daemon-reload
run_cmd systemctl enable chrony || true
run_cmd systemctl enable fake-hwclock || true
run_cmd systemctl enable signage-node.service

log "8. Mengonfigurasi autologin sesi grafis (LightDM / GDM3 / labwc), autostart kiosk, & matikan blanking..."
SIGNAGE_HOME="/home/${SIGNAGE_USER}"
run_cmd mkdir -p "${SIGNAGE_HOME}/.config/autostart" "${SIGNAGE_HOME}/.config/labwc"
run_cmd install -m 0644 -o "$SIGNAGE_USER" -g "$SIGNAGE_USER" \
  "${SCRIPT_DIR}/signage-kiosk.desktop" "${SIGNAGE_HOME}/.config/autostart/signage-kiosk.desktop"

if [[ "$DRY_RUN" -eq 1 ]]; then
  printf '[DRY-RUN] Tambahkan %s/signage-kiosk.sh & ke %s/.config/labwc/autostart (idempoten)\n' "$BIN_DIR" "$SIGNAGE_HOME"
  printf '[DRY-RUN] Konfigurasi autologin LightDM (/etc/lightdm/lightdm.conf.d/50-signage.conf) atau GDM3 (/etc/gdm3/custom.conf)\n'
  printf '[DRY-RUN] Nonaktifkan blanking/DPMS (xset s off -dpms s noblank)\n'
else
  LABWC_AUTOSTART="${SIGNAGE_HOME}/.config/labwc/autostart"
  touch "$LABWC_AUTOSTART"
  if ! grep -Fq "${BIN_DIR}/signage-kiosk.sh" "$LABWC_AUTOSTART"; then
    printf '%s/signage-kiosk.sh &\n' "$BIN_DIR" >> "$LABWC_AUTOSTART"
  fi
  chown -R "${SIGNAGE_USER}:${SIGNAGE_USER}" "${SIGNAGE_HOME}/.config"

  if [[ -d /etc/lightdm ]]; then
    mkdir -p /etc/lightdm/lightdm.conf.d
    cat > /etc/lightdm/lightdm.conf.d/50-signage.conf <<EOF
[Seat:*]
autologin-user=${SIGNAGE_USER}
autologin-user-timeout=0
xserver-command=X -s 0 -dpms
EOF
  elif [[ -f /etc/gdm3/custom.conf ]]; then
    sed -i -e "s/^#\\s*AutomaticLoginEnable.*/AutomaticLoginEnable=true/" \
           -e "s/^#\\s*AutomaticLogin.*/AutomaticLogin=${SIGNAGE_USER}/" /etc/gdm3/custom.conf
  fi
fi

log "9. Verifikasi jalur penulisan: memastikan seluruh penulisan berada di ${STATE_DIR}..."
verify_writable_paths() {
  local svc_file="${SCRIPT_DIR}/signage-node.service"
  local env_src="${SCRIPT_DIR}/node.env.example"
  if [[ "$DRY_RUN" -eq 0 && -f "$SERVICE_DEST" ]]; then
    svc_file="$SERVICE_DEST"
  fi
  if [[ "$DRY_RUN" -eq 0 && -f "$ENV_FILE" ]]; then
    env_src="$ENV_FILE"
  fi

  if ! grep -Eq "^ReadWritePaths=${STATE_DIR}$" "$svc_file"; then
    echo "[install-autostart] ERROR: ReadWritePaths di ${svc_file} wajib tepat ${STATE_DIR}." >&2
    exit 1
  fi
  if ! grep -Eq "^ProtectSystem=strict$" "$svc_file"; then
    echo "[install-autostart] ERROR: ProtectSystem=strict wajib aktif di ${svc_file}." >&2
    exit 1
  fi
  if ! grep -Eq "^SIGNAGE_STATE_DIR=${STATE_DIR}$" "$env_src"; then
    echo "[install-autostart] ERROR: SIGNAGE_STATE_DIR di ${env_src} wajib ${STATE_DIR}." >&2
    exit 1
  fi
  if ! grep -Eq "^SIGNAGE_PROFILE_DIR=${STATE_DIR}/" "$env_src"; then
    echo "[install-autostart] ERROR: SIGNAGE_PROFILE_DIR di ${env_src} wajib di bawah ${STATE_DIR}/." >&2
    exit 1
  fi
  log "Verifikasi jalur penulisan OK: seluruh state & profil Chromium terkungkung di ${STATE_DIR}."
}
verify_writable_paths

# SN1-6 / ND-01/02/03/07/09/13: Pengerasan OS penuh (dijalankan SEBELUM --overlay)
if [[ "$ENABLE_HARDEN" -eq 1 ]]; then
  log "9b. [SN1-6] Menerapkan pengerasan OS penuh (user non-login, polkit, Chromium policy, nftables per-UID, usbguard, VT lock, ctrl-alt-del mask, unattended-upgrades)..."

  # ND-01: User terpisah signage & signage-ui tanpa shell interaktif (/usr/sbin/nologin) & tanpa sudo
  run_cmd usermod --shell /usr/sbin/nologin "$SIGNAGE_USER" || true
  if ! id -u "$SIGNAGE_UI_USER" >/dev/null 2>&1; then
    run_cmd useradd --create-home --shell /usr/sbin/nologin --groups video,audio,render "$SIGNAGE_UI_USER"
  fi
  run_cmd chown -R root:root "$OPT_DIR"
  run_cmd chmod 0755 "$OPT_DIR"

  # ND-01: Polkit terbatas (hanya restart signage-node.service & reboot)
  run_cmd install -d -m 0755 /etc/polkit-1/rules.d
  run_cmd install -m 0644 -o root -g root "${SCRIPT_DIR}/polkit-signage.rules" /etc/polkit-1/rules.d/50-signage.rules

  # ND-13: Kebijakan Chromium terkelola dimiliki root
  run_cmd install -d -m 0755 /etc/chromium/policies/managed
  run_cmd install -m 0644 -o root -g root "${SCRIPT_DIR}/chromium-policy.json" /etc/chromium/policies/managed/signage.json

  # ND-02 / ND-03 / SEC-T41: Firewall nftables per-UID
  SERVER_HOST_ONLY="$(printf '%s' "${SERVER_URL:-https://127.0.0.1}" | sed -E 's|^https://([^/:]+).*|\1|')"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] Pasang %s/nftables-signage.conf -> /etc/nftables.conf (SERVER_IP=%s) & aktifkan nftables\n' "$SCRIPT_DIR" "$SERVER_HOST_ONLY"
  else
    sed "s/__SIGNAGE_SERVER_IP__/${SERVER_HOST_ONLY}/g" "${SCRIPT_DIR}/nftables-signage.conf" > /etc/nftables.conf
    chmod 0600 /etc/nftables.conf
    systemctl enable --now nftables || true
  fi

  # ND-07 / SEC-T39: USBGuard (hanya HID keyboard; tolak USB storage & USB Ethernet)
  run_cmd install -d -m 0750 /etc/usbguard
  run_cmd install -m 0600 -o root -g root "${SCRIPT_DIR}/usbguard-rules.conf" /etc/usbguard/rules.conf
  run_cmd systemctl enable --now usbguard || true

  # ND-02: Matikan SSH secara bawaan (hanya aktif via signage-maintenance on)
  run_cmd systemctl disable --now ssh || true

  # ND-07: Nonaktifkan Ctrl+Alt+Del & pindah VT (DontVTSwitch + mask getty@tty2..6)
  run_cmd systemctl mask ctrl-alt-del.target
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] Tulis /etc/X11/xorg.conf.d/10-signage-novt.conf (Option "DontVTSwitch" "true") & mask getty@tty{2..6}\n'
  else
    install -d -m 0755 /etc/X11/xorg.conf.d
    cat > /etc/X11/xorg.conf.d/10-signage-novt.conf <<'XORGEOF'
Section "ServerFlags"
    Option "DontVTSwitch" "true"
    Option "DontZap" "true"
EndSection
XORGEOF
    for tty in tty2 tty3 tty4 tty5 tty6; do
      systemctl mask "getty@${tty}.service" >/dev/null 2>&1 || true
    done
  fi

  # ND-09: Pembaruan keamanan otomatis (unattended-upgrades) untuk profil B
  if [[ "$ENABLE_OVERLAY" -eq 0 ]]; then
    run_cmd apt-get install -y unattended-upgrades nftables usbguard polkitd
  else
    run_cmd apt-get install -y nftables usbguard polkitd unattended-upgrades
  fi
fi

# Langkah TERAKHIR & TERPISAH (SDD §10.12): aktifkan root read-only overlayfs hanya bila diminta eksplisit
if [[ "$ENABLE_OVERLAY" -eq 1 ]]; then
  log "10. [TERAKHIR] Mengaktifkan root read-only overlayfs (profil A, SDD §10.12)..."
  run_cmd systemctl disable --now ssh >/dev/null 2>&1 || true
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[DRY-RUN] raspi-config nonint enable_overlayfs (aktifkan root read-only overlay setelah partisi data terverifikasi)\n'
  else
    if command -v raspi-config >/dev/null 2>&1; then
      raspi-config nonint enable_overlayfs
    else
      log "PERINGATAN: raspi-config tidak ditemukan; aktifkan overlayfs sesuai distro host."
    fi
  fi
fi

cat <<EOF

=== Ringkasan Instalasi Digital Signage Node ===
- User layanan       : ${SIGNAGE_USER}
- Direktori aplikasi : ${OPT_DIR}
- Direktori state    : ${STATE_DIR} (izin 0700)
- Berkas konfigurasi : ${ENV_FILE}
- Unit systemd       : ${SERVICE_DEST} (enabled)
- Skrip kiosk        : ${BIN_DIR}/signage-kiosk.sh
- Mode pemeliharaan  : /usr/local/sbin/signage-maintenance (on|off|status)
- Mode dry-run       : ${DRY_RUN}
- Overlay read-only  : ${ENABLE_OVERLAY}

PERINGATAN MANUAL BIOS/UEFI:
  Pastikan opsi BIOS "Power On after AC Loss" / "Restore on AC Power Loss = Always On"
  diaktifkan pada perangkat keras agar layar menyala otomatis pasca mati listrik.
EOF
