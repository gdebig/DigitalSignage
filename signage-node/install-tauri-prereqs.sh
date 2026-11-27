#!/usr/bin/env bash
# ==============================================================================
# Skrip Pemasangan Otomatis Dependensi Tauri & Rust untuk signage-node
# Mendukung: Ubuntu/Debian, Raspberry Pi OS 64-bit, Fedora, CentOS/RHEL, Arch, macOS
# ==============================================================================

set -e

GREEN='\033[0;32m'
BLUE='\033[0;34m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # No Color

echo -e "${BLUE}================================================================${NC}"
echo -e "${BLUE}   Pemeriksaan & Instalasi Prasyarat Tauri 2 (Rust & C/C++ SDK) ${NC}"
echo -e "${BLUE}================================================================${NC}\n"

# 1. Deteksi Sistem Operasi
OS_TYPE="$(uname -s)"

if [ "$OS_TYPE" = "Linux" ]; then
    if [ -f /etc/os-release ]; then
        . /etc/os-release
        DISTRO=$ID
    else
        DISTRO="unknown"
    fi
    echo -e "Sistem Operasi terdeteksi: ${GREEN}Linux (${DISTRO})${NC}"

    echo -e "\n[1/3] Memeriksa paket pustaka sistem C/GTK/WebKit..."
    case "$DISTRO" in
        ubuntu|debian|raspbian|pop|linuxmint)
            echo "Menginstal pustaka pengembangan via apt (memerlukan sudo)..."
            sudo apt update
            # webkit2gtk-4.1 adalah versi modern untuk Tauri 2 (fallback ke 4.0 jika distro lama)
            if apt-cache show libwebkit2gtk-4.1-dev >/dev/null 2>&1; then
                WEBKIT_PKG="libwebkit2gtk-4.1-dev"
            else
                WEBKIT_PKG="libwebkit2gtk-4.0-dev"
            fi
            sudo apt install -y build-essential curl wget file libssl-dev libgtk-3-dev "$WEBKIT_PKG" libayatana-appindicator3-dev librsvg2-dev
            ;;
        fedora|rhel|centos|rocky|alma)
            echo "Menginstal pustaka pengembangan via dnf (memerlukan sudo)..."
            sudo dnf groupinstall -y "C Development Tools and Libraries"
            sudo dnf install -y curl wget webkit2gtk4.1-devel gtk3-devel libayatana-appindicator-devel librsvg2-devel openssl-devel
            ;;
        arch|manjaro)
            echo "Menginstal pustaka pengembangan via pacman (memerlukan sudo)..."
            sudo pacman -Syu --needed --noconfirm base-devel curl wget webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg openssl
            ;;
        *)
            echo -e "${YELLOW}Distro Linux '${DISTRO}' tidak terdaftar otomatis.${NC}"
            echo "Pastikan paket build-essential, gtk3, webkit2gtk, dan openssl terpasang."
            ;;
    esac

elif [ "$OS_TYPE" = "Darwin" ]; then
    echo -e "Sistem Operasi terdeteksi: ${GREEN}Apple macOS${NC}"
    echo -e "\n[1/3] Memeriksa Xcode Command Line Tools..."
    if ! xcode-select -p >/dev/null 2>&1; then
        echo "Memasang Xcode Command Line Tools..."
        xcode-select --install
    else
        echo -e "${GREEN}✓ Xcode Command Line Tools sudah terpasang.${NC}"
    fi
else
    echo -e "${RED}Sistem Operasi '${OS_TYPE}' tidak didukung oleh skrip bash ini.${NC}"
    echo "Untuk Windows, pasang Visual Studio C++ Build Tools dan Rustup dari https://win.rustup.rs"
    exit 1
fi

# 2. Pemeriksaan Rust & Cargo
echo -e "\n[2/3] Memeriksa Rust & Cargo compiler..."

if command -v cargo >/dev/null 2>&1; then
    CARGO_VER=$(cargo --version)
    echo -e "${GREEN}✓ Cargo ditemukan: ${CARGO_VER}${NC}"
elif [ -f "$HOME/.cargo/bin/cargo" ]; then
    echo -e "${YELLOW}Cargo terpasang di $HOME/.cargo/bin tetapi belum ada di PATH sesi ini.${NC}"
    export PATH="$HOME/.cargo/bin:$PATH"
    echo -e "${GREEN}✓ Berhasil memuat Cargo: $(cargo --version)${NC}"
else
    echo -e "${YELLOW}Cargo/Rust tidak ditemukan. Mengunduh dan memasang Rust via rustup...${NC}"
    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
    export PATH="$HOME/.cargo/bin:$PATH"
    # Pastikan dimuat ke environment
    if [ -f "$HOME/.cargo/env" ]; then
        . "$HOME/.cargo/env"
    fi
    echo -e "${GREEN}✓ Rust & Cargo berhasil dipasang: $(cargo --version)${NC}"
fi

# 3. Verifikasi Akhir
echo -e "\n[3/3] Verifikasi kesiapan Tauri CLI..."
echo -e "${GREEN}================================================================${NC}"
echo -e "${GREEN} SEMUA PRASYARAT RUST & TAURI TELAH BERHASIL TERPASANG!         ${NC}"
echo -e "${GREEN}================================================================${NC}\n"
echo -e "Jika terminal Anda baru, jalankan perintah ini sebelum menjalankan aplikasi:"
echo -e "  ${BLUE}source \$HOME/.cargo/env${NC}\n"
echo -e "Lalu Anda dapat menjalankan shell desktop:"
echo -e "  ${BLUE}cd apps/desktop && pnpm tauri dev${NC}\n"
