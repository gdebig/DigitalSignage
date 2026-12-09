#!/usr/bin/env bash
set -euo pipefail

# SK1-8 / SV-27: Skrip pengerasan host Linux untuk signage-server:
# - SSH (kunci publik saja, tolak root login & sandi)
# - Firewall (hanya 443/tcp dari VLAN signage & subnet admin; SSH hanya dari subnet admin)
# - fail2ban (perlindungan brute-force sshd)
# - unattended-upgrades (pembaruan keamanan otomatis)

DRY_RUN=0
SSH_PORT=22
ADMIN_SUBNET="10.0.0.0/24"
SIGNAGE_VLAN="10.10.0.0/24"

usage() {
  cat <<EOF
Penggunaan: $0 [opsi]
  --admin-subnet <CIDR>    Subnet admin untuk akses SSH & HTTPS (default: 10.0.0.0/24)
  --signage-vlan <CIDR>    VLAN node signage untuk akses HTTPS 443/tcp (default: 10.10.0.0/24)
  --ssh-port <port>        Port SSH (default: 22)
  --dry-run                Tampilkan konfigurasi tanpa mengubah sistem
  -h, --help               Tampilkan bantuan ini
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --admin-subnet)
      ADMIN_SUBNET="${2:-}"
      shift 2
      ;;
    --signage-vlan)
      SIGNAGE_VLAN="${2:-}"
      shift 2
      ;;
    --ssh-port)
      SSH_PORT="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Opsi tidak dikenal: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

SSH_DROPIN="# Digital Signage Host Hardening (SV-27)
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
AllowAgentForwarding no
AllowTcpForwarding no
X11Forwarding no
MaxAuthTries 3
"

FAIL2BAN_JAIL="# Digital Signage fail2ban sshd jail (SV-27)
[sshd]
enabled = true
port = ${SSH_PORT}
maxretry = 5
bantime = 1h
findtime = 10m
"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY-RUN] === 1. SSH Hardening (/etc/ssh/sshd_config.d/99-signage-hardening.conf) ==="
  echo "$SSH_DROPIN"
  echo "[DRY-RUN] === 2. Firewall (ufw) ==="
  echo "ufw default deny incoming"
  echo "ufw default allow outgoing"
  echo "ufw allow from ${SIGNAGE_VLAN} to any port 443 proto tcp"
  echo "ufw allow from ${ADMIN_SUBNET} to any port 443 proto tcp"
  echo "ufw allow from ${ADMIN_SUBNET} to any port ${SSH_PORT} proto tcp"
  echo "ufw --force enable"
  echo "[DRY-RUN] === 3. fail2ban (/etc/fail2ban/jail.d/signage.local) ==="
  echo "$FAIL2BAN_JAIL"
  echo "[DRY-RUN] === 4. unattended-upgrades ==="
  echo "apt-get install -y unattended-upgrades fail2ban ufw && dpkg-reconfigure -f noninteractive unattended-upgrades"
  exit 0
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "Skrip ini harus dijalankan sebagai root (atau gunakan --dry-run)." >&2
  exit 1
fi

install -d -m 0755 /etc/ssh/sshd_config.d
printf '%s' "$SSH_DROPIN" > /etc/ssh/sshd_config.d/99-signage-hardening.conf
chmod 0644 /etc/ssh/sshd_config.d/99-signage-hardening.conf
sshd -t && systemctl reload sshd || systemctl reload ssh || true

if command -v apt-get >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ufw fail2ban unattended-upgrades
fi

if command -v ufw >/dev/null 2>&1; then
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow from "$SIGNAGE_VLAN" to any port 443 proto tcp
  ufw allow from "$ADMIN_SUBNET" to any port 443 proto tcp
  ufw allow from "$ADMIN_SUBNET" to any port "$SSH_PORT" proto tcp
  ufw --force enable
fi

install -d -m 0755 /etc/fail2ban/jail.d
printf '%s' "$FAIL2BAN_JAIL" > /etc/fail2ban/jail.d/signage.local
systemctl enable --now fail2ban || true

if command -v dpkg-reconfigure >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive dpkg-reconfigure -f noninteractive unattended-upgrades || true
fi

echo "Host hardening selesai."
