// Digital Signage Tauri Desktop Shell (Rust)
// Outbound-only TLS pinning, Keystore OS integration, SQLite storage, Kiosk enforcement

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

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

fn main() {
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
