#!/usr/bin/env node

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

function checkRust() {
  // 1. Cek apakah cargo sudah bisa diakses di PATH saat ini
  try {
    const version = execSync('cargo --version', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    // Cargo ditemukan dan berfungsi
    return true;
  } catch {
    // Cargo tidak ada di PATH
  }

  // 2. Cek apakah terpasang di ~/.cargo/bin (kasus umum setelah install rustup tapi belum buka terminal baru)
  const homeCargo = path.join(os.homedir(), '.cargo', 'bin', os.platform() === 'win32' ? 'cargo.exe' : 'cargo');
  if (fs.existsSync(homeCargo)) {
    console.warn('\x1b[33m%s\x1b[0m', '------------------------------------------------------------------');
    console.warn('\x1b[33m%s\x1b[0m', '⚠️  Rust & Cargo terpasang, tetapi belum dimuat di PATH terminal ini!');
    console.warn('\x1b[33m%s\x1b[0m', '------------------------------------------------------------------');
    if (os.platform() === 'win32') {
      console.warn('Silakan restart terminal PowerShell / Command Prompt Anda.');
    } else {
      console.warn('Jalankan perintah ini di terminal sebelum menjalankan tauri dev:');
      console.warn('\x1b[36m%s\x1b[0m', '  source $HOME/.cargo/env');
    }
    console.warn('\x1b[33m%s\x1b[0m\n', '------------------------------------------------------------------');
    process.exit(1);
  }

  // 3. Rust & Cargo belum terpasang sama sekali pada mesin fresh install
  console.error('\x1b[31m%s\x1b[0m', '==================================================================');
  console.error('\x1b[31m%s\x1b[0m', '❌ ERROR: Rust & Cargo compiler belum terpasang di komputer ini!');
  console.error('\x1b[31m%s\x1b[0m', '==================================================================');
  console.error('Tauri membutuhkan Rust toolchain untuk mengompilasi shell desktop.');
  console.error('\nPANDUAN INSTALASI CEPAT:');

  if (os.platform() === 'linux') {
    console.error('\x1b[32m%s\x1b[0m', 'Opsi 1 (Otomatis):');
    console.error('  Jalankan skrip instalasi otomatis di folder signage-node:');
    console.error('\x1b[36m%s\x1b[0m', '  ./install-tauri-prereqs.sh\n');
    console.error('\x1b[32m%s\x1b[0m', 'Opsi 2 (Manual Ubuntu/Debian/Raspberry Pi):');
    console.error('\x1b[36m%s\x1b[0m', '  sudo apt update && sudo apt install -y build-essential curl libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev');
    console.error('\x1b[36m%s\x1b[0m', '  curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y');
    console.error('\x1b[36m%s\x1b[0m', '  source $HOME/.cargo/env\n');
  } else if (os.platform() === 'win32') {
    console.error('1. Pasang Visual Studio C++ Build Tools.');
    console.error('2. Unduh dan pasang Rust dari: https://win.rustup.rs');
    console.error('3. Restart terminal PowerShell / CMD Anda.\n');
  } else if (os.platform() === 'darwin') {
    console.error('1. xcode-select --install');
    console.error('2. curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y');
    console.error('3. source $HOME/.cargo/env\n');
  }

  console.error('\x1b[33m%s\x1b[0m', '💡 ALTERNATIF TANPA RUST (REKOMENDASI DISPLAY NODE):');
  console.error('Display node Anda TIDAK WAJIB mengompilasi Rust! Anda bisa langsung menjalankan:');
  console.error('\x1b[36m%s\x1b[0m', '  cd signage-node');
  console.error('\x1b[36m%s\x1b[0m', '  npm start');
  console.error('Lalu buka browser (Chrome/Edge) dalam mode Kiosk:');
  console.error('\x1b[36m%s\x1b[0m', '  google-chrome --kiosk --autoplay-policy=no-user-gesture-required http://localhost:5174/\n');
  console.error('\x1b[31m%s\x1b[0m', '==================================================================\n');

  process.exit(1);
}

checkRust();
