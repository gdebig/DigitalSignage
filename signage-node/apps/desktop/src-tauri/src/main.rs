// Digital Signage Desktop Launcher (Rust / Tauri 2)
// Meluncurkan satu instance player melalui peramban sistem dalam mode fullscreen.
// Jendela WebView Kiosk Tauri dinonaktifkan (windows: []) agar tidak membuka dua player bersamaan.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

fn configure_browser_stdio(cmd: &mut Command) {
    // Redam spam log GLib/GTK/UPower internal browser di terminal kecuali SIGNAGE_BROWSER_LOGS=1
    if env::var("SIGNAGE_BROWSER_LOGS").ok().as_deref() != Some("1") {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }
}

/// Meluncurkan satu peramban native sistem operasi langsung dalam mode Fullscreen
/// (tanpa membuka jendela Kiosk WebView kedua) dengan kebijakan audio autoplay aktif.
fn launch_fullscreen_browser(target_url: &str, app_handle: tauri::AppHandle) {
    let url = target_url.to_string();

    thread::spawn(move || {
        // Beri jeda singkat agar server frontend lokal siap menerima koneksi
        thread::sleep(Duration::from_millis(400));

        println!("[Signage Launcher] Membuka player di browser fullscreen: {}", url);

        #[cfg(target_os = "linux")]
        {
            let app_flag = format!("--app={}", url);
            let chromium_args = |app_arg: &str| {
                vec![
                    "--start-fullscreen".to_string(),
                    "--noerrdialogs".to_string(),
                    "--disable-infobars".to_string(),
                    "--no-first-run".to_string(),
                    "--autoplay-policy=no-user-gesture-required".to_string(),
                    app_arg.to_string(),
                ]
            };

            let candidates: Vec<(&str, Vec<String>)> = vec![
                ("google-chrome", chromium_args(&app_flag)),
                ("google-chrome-stable", chromium_args(&app_flag)),
                ("chromium-browser", chromium_args(&app_flag)),
                ("chromium", chromium_args(&app_flag)),
                ("microsoft-edge", chromium_args(&app_flag)),
                ("brave-browser", chromium_args(&app_flag)),
                // Firefox tidak menyediakan --start-fullscreen; gunakan --kiosk untuk layar penuh
                ("firefox", vec!["--kiosk".to_string(), url.clone()]),
            ];

            let mut launched = false;
            for (browser_bin, args) in candidates {
                let mut cmd = Command::new(browser_bin);
                cmd.args(&args);
                configure_browser_stdio(&mut cmd);

                if let Ok(mut child) = cmd.spawn() {
                    println!(
                        "[Signage Launcher] Berhasil membuka {} dalam mode fullscreen",
                        browser_bin
                    );
                    launched = true;
                    let _ = child.wait();
                    break;
                }
            }

            if !launched {
                println!("[Signage Launcher] Browser Chromium/Firefox tidak ditemukan, membuka dengan xdg-open...");
                let mut cmd = Command::new("xdg-open");
                cmd.arg(&url);
                configure_browser_stdio(&mut cmd);
                if let Ok(mut child) = cmd.spawn() {
                    let _ = child.wait();
                }
            }
        }

        #[cfg(target_os = "windows")]
        {
            let app_flag = format!("--app={}", url);
            let args = [
                "--start-fullscreen",
                "--noerrdialogs",
                "--disable-infobars",
                "--no-first-run",
                "--autoplay-policy=no-user-gesture-required",
                app_flag.as_str(),
            ];

            if let Ok(mut child) = Command::new("msedge.exe").args(args).spawn() {
                let _ = child.wait();
            } else if let Ok(mut child) = Command::new("chrome.exe").args(args).spawn() {
                let _ = child.wait();
            } else if let Ok(mut child) = Command::new("cmd").args(["/C", "start", "", &url]).spawn() {
                let _ = child.wait();
            }
        }

        #[cfg(target_os = "macos")]
        {
            let app_flag = format!("--app={}", url);
            let args = [
                "--start-fullscreen",
                "--noerrdialogs",
                "--disable-infobars",
                "--no-first-run",
                "--autoplay-policy=no-user-gesture-required",
                app_flag.as_str(),
            ];

            if let Ok(mut child) = Command::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
                .args(args)
                .spawn()
            {
                let _ = child.wait();
            } else if let Ok(mut child) = Command::new("open").arg(&url).spawn() {
                let _ = child.wait();
            }
        }

        app_handle.exit(0);
    });
}

fn main() {
    let target_url = "http://127.0.0.1:5174/";

    tauri::Builder::default()
        .setup(move |app| {
            // Mode Kiosk WebView Tauri dinonaktifkan (windows: [] di tauri.conf.json).
            // Hanya satu player yang diluncurkan melalui browser sistem dalam mode fullscreen.
            launch_fullscreen_browser(target_url, app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running signage node launcher");
}
