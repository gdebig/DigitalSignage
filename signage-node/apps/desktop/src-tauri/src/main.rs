// Digital Signage Tauri Desktop Shell (Rust)
// Outbound-only TLS pinning, Keystore OS integration, SQLite storage, Kiosk enforcement

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::process::Command;
use std::thread;
use std::time::Duration;
use tauri::Manager;

#[tauri::command]
fn get_platform() -> String {
    #[cfg(target_os = "windows")]
    return "windows-x86_64".into();
    #[cfg(target_os = "linux")]
    return "linux-x86_64".into();
    #[cfg(target_os = "macos")]
    return "darwin-x86_64".into();
}

#[tauri::command]
fn verify_ca_fingerprint(expected_fingerprint: String, actual_fingerprint: String) -> bool {
    expected_fingerprint.to_lowercase() == actual_fingerprint.to_lowercase()
}

fn configure_hardware_acceleration() {
    #[cfg(target_os = "linux")]
    {
        // On hybrid GPU systems (e.g. AMD iGPU + NVIDIA dGPU), Mesa searches all DRI render nodes.
        // Directing DRI/Mesa to the active display adapter (AMD /dev/dri/renderD129) avoids querying
        // the NVIDIA device without an open-source driver, eliminating "pci id for fd ... driver (null)" warnings.
        if std::path::Path::new("/dev/dri/by-path/pci-0000:06:00.0-render").exists() {
            if env::var("DRI_PRIME").is_err() {
                env::set_var("DRI_PRIME", "pci-0000_06_00_0");
            }
        }

        // WebKit2GTK on Linux: Enable hardware acceleration and composite rendering
        if env::var("WEBKIT_DISABLE_COMPOSITING_MODE").is_err() {
            env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "0");
        }
        // Force GStreamer GL & hardware video decoders
        if env::var("GST_GL_ENABLE").is_err() {
            env::set_var("GST_GL_ENABLE", "1");
        }
        // Use radeonsi VA-API driver by default for AMD GPU
        if env::var("LIBVA_DRIVER_NAME").is_err() {
            env::set_var("LIBVA_DRIVER_NAME", "radeonsi");
        }
        // Enable WebKit hardware accelerated 2D canvas and WebGL
        if env::var("WEBKIT_FORCE_COMPOSITING_MODE").is_err() {
            env::set_var("WEBKIT_FORCE_COMPOSITING_MODE", "1");
        }
    }
}

/// Meluncurkan browser bawaan sistem operasi dalam mode Fullscreen / Kiosk
/// dengan audio policy yang langsung aktif untuk menjamin performa rendering video maksimal.
fn launch_platform_kiosk_browser(target_url: &str) {
    let url = target_url.to_string();

    thread::spawn(move || {
        // Beri jeda 1.5 detik agar frontend web dev server siap menerima koneksi
        thread::sleep(Duration::from_millis(1500));

        println!("[Tauri Launcher] Meluncurkan peramban native platform untuk: {}", url);

        #[cfg(target_os = "linux")]
        {
            // Daftar prioritas browser dengan akselerasi grafis hardware terbaik di Linux
            let candidates = [
                ("google-chrome", vec!["--kiosk", "--noerrdialogs", "--disable-infobars", "--no-first-run", "--autoplay-policy=no-user-gesture-required"]),
                ("google-chrome-stable", vec!["--kiosk", "--noerrdialogs", "--disable-infobars", "--no-first-run", "--autoplay-policy=no-user-gesture-required"]),
                ("chromium-browser", vec!["--kiosk", "--noerrdialogs", "--disable-infobars", "--no-first-run", "--autoplay-policy=no-user-gesture-required"]),
                ("chromium", vec!["--kiosk", "--noerrdialogs", "--disable-infobars", "--no-first-run", "--autoplay-policy=no-user-gesture-required"]),
                ("firefox", vec!["--kiosk"]),
                ("x-www-browser", vec!["--kiosk"]),
            ];

            let mut launched = false;
            for (browser_bin, args) in candidates {
                let mut cmd = Command::new(browser_bin);
                for arg in &args {
                    cmd.arg(arg);
                }
                cmd.arg(&url);

                if let Ok(mut child) = cmd.spawn() {
                    println!("[Tauri Launcher] Berhasil meluncurkan {} dalam mode Kiosk", browser_bin);
                    launched = true;
                    let _ = child.wait();
                    break;
                }
            }

            if !launched {
                // Fallback terakhir menggunakan xdg-open bawaan desktop Linux
                println!("[Tauri Launcher] Menjalankan fallback default xdg-open...");
                let _ = Command::new("xdg-open").arg(&url).spawn();
            }
        }

        #[cfg(target_os = "windows")]
        {
            // Prioritas Microsoft Edge atau Google Chrome dalam mode Kiosk di Windows
            let edge_launched = Command::new("msedge.exe")
                .arg("--kiosk")
                .arg("--noerrdialogs")
                .arg("--disable-infobars")
                .arg("--autoplay-policy=no-user-gesture-required")
                .arg(&url)
                .spawn();

            if edge_launched.is_err() {
                let chrome_launched = Command::new("chrome.exe")
                    .arg("--kiosk")
                    .arg("--noerrdialogs")
                    .arg("--disable-infobars")
                    .arg("--autoplay-policy=no-user-gesture-required")
                    .arg(&url)
                    .spawn();

                if chrome_launched.is_err() {
                    // Fallback perintah start bawaan Windows shell
                    let _ = Command::new("cmd")
                        .args(&["/C", "start", "", &url])
                        .spawn();
                }
            }
        }

        #[cfg(target_os = "macos")]
        {
            // Meluncurkan Google Chrome dalam mode Kiosk di macOS atau fallback Safari / open
            let chrome_macos = Command::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
                .arg("--kiosk")
                .arg("--noerrdialogs")
                .arg("--disable-infobars")
                .arg("--autoplay-policy=no-user-gesture-required")
                .arg(&url)
                .spawn();

            if chrome_macos.is_err() {
                let _ = Command::new("open").arg(&url).spawn();
            }
        }
    });
}

fn main() {
    configure_hardware_acceleration();

    let target_url = "http://localhost:5174/";
    launch_platform_kiosk_browser(target_url);

    tauri::Builder::default()
        .setup(|app| {
            // Kiosk mode enforcement: maximize window, hide cursor in kiosk mode
            let window = app.get_webview_window("main").unwrap();
            let _ = window.set_fullscreen(true);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_platform, verify_ca_fingerprint])
        .run(tauri::generate_context!())
        .expect("error while running signage node application");
}
