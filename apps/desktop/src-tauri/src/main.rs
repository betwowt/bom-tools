#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{Emitter, LogicalSize, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

const APP_WINDOW_TITLE: &str = "BOM tools";
const BACKEND_BYTES: &[u8] = include_bytes!("../../backend/lcsc-review-server.exe");

struct BackendProcess(Mutex<Option<Child>>);

fn data_dir() -> PathBuf {
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| env::temp_dir())
        .join("LCSC-ReviewDesk")
}

fn tauri_log(message: &str) {
    let path = data_dir().join("logs").join("tauri.log");
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[{}] {}", now_iso_approx(), message);
    }
}

fn now_iso_approx() -> String {
    // Avoid extra deps: milliseconds since UNIX epoch are enough for diagnostics.
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => format!("unix-ms={}", d.as_millis()),
        Err(_) => "unix-ms=0".to_string(),
    }
}

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn extract_backend() -> Result<PathBuf, String> {
    let dir = data_dir().join("backend");
    fs::create_dir_all(&dir).map_err(|err| format!("创建后端目录失败: {err}"))?;
    let hash = fnv1a(BACKEND_BYTES);
    let target = dir.join(format!("lcsc-review-server-{hash:016x}.exe"));
    if let Ok(meta) = fs::metadata(&target) {
        if meta.len() == BACKEND_BYTES.len() as u64 {
            return Ok(target);
        }
    }
    let tmp = dir.join(format!("lcsc-review-server-{hash:016x}.tmp"));
    fs::write(&tmp, BACKEND_BYTES).map_err(|err| format!("释放内嵌后端失败: {err}"))?;
    let _ = fs::remove_file(&target);
    fs::rename(&tmp, &target).map_err(|err| format!("安装后端可执行文件失败: {err}"))?;
    Ok(target)
}

fn find_repo_root() -> Option<PathBuf> {
    let mut starts: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            starts.push(parent.to_path_buf());
        }
    }
    if let Ok(cwd) = env::current_dir() {
        starts.push(cwd);
    }
    for start in starts {
        let mut dir = start;
        for _ in 0..10 {
            if dir.join("src").join("cli.js").is_file() && dir.join("apps").join("desktop").is_dir() {
                return Some(dir);
            }
            let parent = dir.parent()?.to_path_buf();
            if parent == dir {
                break;
            }
            dir = parent;
        }
    }
    None
}

fn start_backend() -> Result<(Child, String), String> {
    let backend = extract_backend()?;
    let port_file = env::temp_dir().join(format!("lcsc-reviewdesk-port-{}.txt", std::process::id()));
    let _ = fs::remove_file(&port_file);

    let repo_root = find_repo_root();
    let mut command = Command::new(&backend);
    command
        .arg("--server-only")
        .arg("--port")
        .arg("0")
        .env("LCSC_PORT_FILE", &port_file)
        .env("LCSC_EMBEDDED_CLI", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(root) = &repo_root {
        command.current_dir(root).env("LCSC_REPO_DIR", root);
        tauri_log(&format!("repo root: {}", root.display()));
    } else {
        tauri_log("repo root not found from exe ancestors; using default");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command.spawn().map_err(|err| format!("启动后端失败: {err}"))?;
    let deadline = Instant::now() + Duration::from_secs(25);
    let mut port: Option<u16> = None;
    while Instant::now() < deadline {
        if let Ok(mut exit) = child.try_wait() {
            if let Some(status) = exit.take() {
                let _ = fs::remove_file(&port_file);
                return Err(format!("后端提前退出: {status}"));
            }
        }
        if let Ok(text) = fs::read_to_string(&port_file) {
            if let Ok(parsed) = text.trim().parse::<u16>() {
                if parsed > 0 {
                    port = Some(parsed);
                    break;
                }
            }
        }
        thread::sleep(Duration::from_millis(80));
    }
    let _ = fs::remove_file(&port_file);
    let port = port.ok_or_else(|| "等待后端端口超时（25 秒）".to_string())?;
    let probe = format!("127.0.0.1:{port}");
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&probe.parse().map_err(|e| format!("端口解析失败: {e}"))?, Duration::from_millis(250)).is_ok() {
            break;
        }
        thread::sleep(Duration::from_millis(80));
    }
    let url = format!("http://127.0.0.1:{port}/");
    // Keep the external Agent CLI (apps/desktop/tools/agent-ctl.mjs) auto-discovery contract.
    let _ = fs::write(data_dir().join("port.txt"), port.to_string());
    tauri_log(&format!("backend ready on {url}"));
    Ok((child, url))
}

const LCSC_BROWSER_LABEL: &str = "lcsc-browser";
const LCSC_PICKER_SENTINEL_HOST: &str = "lcsc-review-desktop.invalid";
const LCSC_BROWSER_SCRIPT: &str = include_str!("../picker-bar.js");

fn is_lcsc_url(url: &tauri::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    match url.host_str() {
        Some(host) => {
            let host = host.to_ascii_lowercase();
            host == "szlcsc.com"
                || host.ends_with(".szlcsc.com")
                || host == "lcsc.com"
                || host.ends_with(".lcsc.com")
        }
        None => false,
    }
}

fn close_picker_soon(app: tauri::AppHandle) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(140));
        if let Some(window) = app.get_webview_window(LCSC_BROWSER_LABEL) {
            let _ = window.close();
        }
    });
}

/// Open an in-app LCSC browser window (or reuse it), with a bottom picker toolbar injected into the page.
/// Must be async so the sync command does not block the event loop while creating the WebView2 window.
#[tauri::command]
async fn open_lcsc_browser(app: tauri::AppHandle, url: String) -> Result<(), String> {
    let parsed: tauri::Url = url
        .parse()
        .map_err(|err| format!("无效的立创链接：{err}"))?;
    if !is_lcsc_url(&parsed) {
        return Err("只支持在软件内打开立创商城（szlcsc.com / lcsc.com）的 https 链接".to_string());
    }

    if let Some(existing) = app.get_webview_window(LCSC_BROWSER_LABEL) {
        existing
            .navigate(parsed)
            .map_err(|err| format!("切换立创页面失败：{err}"))?;
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let app_nav = app.clone();
    let app_new = app.clone();
    let window = WebviewWindowBuilder::new(&app, LCSC_BROWSER_LABEL, WebviewUrl::External(parsed))
        .title("立创商城选料 - BOM tools")
        .inner_size(1220.0, 860.0)
        .min_inner_size(860.0, 600.0)
        .resizable(true)
        .center()
        .initialization_script(LCSC_BROWSER_SCRIPT)
        .on_navigation(move |url| {
            if url.host_str() == Some(LCSC_PICKER_SENTINEL_HOST) {
                let action = url.path().trim_matches('/');
                if action == "pick" {
                    let payload: HashMap<String, String> = url.query_pairs().into_owned().collect();
                    let _ = app_nav.emit("lcsc-picker-pick", payload);
                    close_picker_soon(app_nav.clone());
                } else if action == "close" {
                    close_picker_soon(app_nav.clone());
                }
                return false;
            }
            matches!(url.scheme(), "http" | "https" | "about")
        })
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                if let Some(window) = app_new.get_webview_window(LCSC_BROWSER_LABEL) {
                    let _ = window.navigate(url);
                    let _ = window.set_focus();
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
        .map_err(|err| format!("打开软件内立创商城窗口失败：{err}"))?;
    let _ = window.set_focus();
    Ok(())
}

fn stop_backend(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<BackendProcess>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn main() {
    tauri_log("starting LCSC review desk (Tauri shell)");

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![open_lcsc_browser])
        .setup(|app| {
            let (child, url) = start_backend()?;
            app.manage(BackendProcess(Mutex::new(Some(child))));

            let parsed = url
                .parse()
                .map_err(|err| format!("无效的本机地址 {url}: {err}"))?;
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
                .title(APP_WINDOW_TITLE)
                .inner_size(1320.0, 840.0)
                .min_inner_size(960.0, 640.0)
                .decorations(false)
                .resizable(true)
                .maximized(false)
                .visible(false)
                .build()?;
            // Tauri/Windows may restore a previous maximized/minimized placement; force a clean windowed launch.
            let _ = window.unmaximize();
            let _ = window.unminimize();
            window.set_size(LogicalSize::new(1320.0, 840.0))?;
            window.center()?;
            window.show()?;
            window.set_focus()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|err| {
            let message = format!("初始化桌面壳失败: {err}");
            tauri_log(&message);
            message
        });

    match app {
        Ok(app) => {
            app.run(|app_handle, event| {
                if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
                    stop_backend(app_handle);
                }
            });
        }
        Err(err) => {
            // Logged above; no stdout in the GUI subsystem.
            let _ = err;
            std::process::exit(1);
        }
    }
}

