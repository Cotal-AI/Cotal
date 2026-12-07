mod child;
#[cfg_attr(windows, path = "native_windows.rs")]
#[cfg_attr(target_os = "linux", path = "native_linux.rs")]
#[cfg_attr(target_os = "macos", path = "native_mac.rs")]
mod native;

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::webview::WebviewWindowBuilder;
use tauri::{LogicalSize, Manager, WebviewUrl, WebviewWindow};

type TrialResult<T = ()> = Result<T, Box<dyn std::error::Error>>;
const WIDTH: f64 = 900.0;
const HEIGHT: f64 = 530.0;

fn emit(kind: &str, data: Value) {
    static START: OnceLock<Instant> = OnceLock::new();
    let ms = START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0;
    let epoch_ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0;
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "{}", json!({"kind":kind,"data":data,"nativeMs":ms,"epochMs":epoch_ms}));
    let _ = stdout.flush();
}

fn title(kind: &str, title: String) {
    if let Some(value) = title.strip_prefix("trial:").and_then(|text| serde_json::from_str(text).ok()) {
        emit(kind, value);
    }
}

fn source(data: Value) {
    if let Some(url) = data["url"].as_str().and_then(|url| tauri::Url::parse(url).ok()) {
        if url.path() == "/api/auth/handoff/ended" {
            let next = url.query_pairs().find(|(key, _)| key == "next").map(|(_, value)| value.into_owned());
            emit("ended-address", json!({"url":url.as_str(),"next":next}));
        }
    }
    emit("source", data);
}

fn geometry(window: &WebviewWindow) -> TrialResult {
    let position = window.inner_position()?;
    let size = window.inner_size()?;
    let scale = window.scale_factor()?;
    let logical = size.to_logical::<f64>(scale);
    #[cfg(target_os = "macos")]
    let position = native::content_origin(window, scale).unwrap_or(position);
    emit("geometry", json!({"x":position.x,"y":position.y,"width":size.width,"height":size.height,
        "logicalWidth":logical.width,"logicalHeight":logical.height,"scale":scale}));
    Ok(())
}

fn inventory(window: &WebviewWindow) -> TrialResult {
    let mut windows: Vec<_> = window.webview_windows().into_keys().collect();
    windows.sort();
    emit("inventory", json!({"webviewWindows":windows,
        "webviews":{"status":"not measurable here","reason":"unavailable without the unstable feature"},
        "mainVisible":window.is_visible()?}));
    Ok(())
}

fn command(window: &WebviewWindow, line: &str) -> TrialResult {
    let (name, arg) = line.split_once(' ').unwrap_or((line, ""));
    match name {
        "make" => {
            let (mode, profile) = arg.split_once(' ').unwrap_or((arg, ""));
            child::make(window, mode, profile)?;
        }
        "drop" => child::discard(),
        "geometry" => geometry(window)?,
        "inventory" => inventory(window)?,
        "focus" => window.set_focus()?,
        "resize" => {
            let width: f64 = arg.parse()?;
            window.set_size(LogicalSize::new(width, HEIGHT + (width - WIDTH) / 2.0))?;
        }
        "show" => { window.show()?; window.set_focus()?; inventory(window)?; }
        "close" => window.close()?,
        "local" => window.eval(arg)?,
        "eval" => child::with_view(|view| Ok(view.evaluate_script(arg)?))?,
        "load" => child::with_view(|view| Ok(view.load_url(arg)?))?,
        "url" => child::with_view(|view| { emit("url", json!(view.url()?)); Ok(()) })?,
        "read-cookie" => child::read_cookie("outside", arg)?,
        #[cfg(windows)]
        "child-exists" => child::with_view(|view| { native::child_exists(view); Ok(()) })?,
        "fullscreen" => child::with_view(|view| native::fullscreen(view, arg == "on"))?,
        "preview" => child::with_view(|view| native::preview(view))?,
        #[cfg(target_os = "macos")]
        "stores" => native::list_stores()?,
        #[cfg(target_os = "macos")]
        "remove-store" => native::remove_store()?,
        "quit" => { child::discard(); window.app_handle().exit(0); }
        _ => return Err("unknown command".into()),
    }
    Ok(())
}

fn commands(window: WebviewWindow) {
    let dispatcher = window.clone();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            let window = window.clone();
            let _ = dispatcher.run_on_main_thread(move || {
                let name = line.split(' ').next().unwrap_or_default();
                emit("command-start", json!({"name":name}));
                let error = command(&window, &line).err().map(|e| e.to_string());
                emit("command", json!({"name":name,"error":error}));
            });
        }
    });
}

fn tray(app: &tauri::App) -> TrialResult {
    use tauri::menu::{Menu, MenuItem};
    let reopen = MenuItem::with_id(app, "reopen", "Reopen trial", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&reopen])?;
    tauri::tray::TrayIconBuilder::new()
        .icon(tauri::image::Image::new_owned([32, 96, 188, 255].repeat(16 * 16), 16, 16))
        .temp_dir_path(std::env::var("TRIAL_ROOT")?)
        .tooltip("View Trial")
        .menu(&menu)
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "reopen" {
                if let Some(window) = app.get_webview_window("main") {
                    let result = window.show().and_then(|_| window.set_focus());
                    emit("tray-reopen", json!(result.err().map(|error| error.to_string())));
                }
            }
        })
        .build(app)?;
    Ok(())
}

fn setup(app: &mut tauri::App) -> TrialResult {
    let profile = std::path::PathBuf::from(std::env::var("TRIAL_ROOT")?).join("local");
    let local = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("probe.html".into()))
        .title("View Trial").inner_size(WIDTH, HEIGHT).center()
        .data_directory(profile)
        .incognito(cfg!(target_os = "macos"))
        .on_document_title_changed(|_, value| title("local", value))
        .build()?;
    let window = local.clone();
    #[cfg(windows)]
    if std::env::var_os("TRIAL_FOCUS_BRIDGE").is_some() {
        local.with_webview(|view| native::attach_local_focus(view.controller()))?;
    }
    let listener = window.clone();
    window.on_window_event(move |event| {
        let result = match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                listener.hide().map_err(Into::into)
            }
            tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. } => {
                child::resize(&listener).and_then(|_| geometry(&listener))
            }
            _ => Ok(()),
        };
        if let Err(error) = result { emit("window-error", json!(error.to_string())); }
    });
    let tray_error = tray(app).err().map(|e| e.to_string());
    emit("setup", json!({"trayError":tray_error}));
    geometry(&window)?;
    commands(window);
    Ok(())
}

fn main() {
    let version = wry::webview_version();
    emit("engine", json!({"os":std::env::consts::OS,"wry":"0.57.1",
        "version":version.as_ref().ok(),"versionError":version.err().map(|e| e.to_string())}));
    tauri::Builder::default().setup(setup).run(tauri::generate_context!())
        .expect("could not run the trial window");
}
