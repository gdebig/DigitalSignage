// Digital Signage Tauri Desktop Shell (Rust)
// Outbound-only TLS pinning, Keystore OS integration, SQLite storage, Kiosk enforcement

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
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

fn main() {
    configure_hardware_acceleration();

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
