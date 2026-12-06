use std::io::{self, BufRead, Write};
use std::sync::Mutex;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::window::WindowBuilder;
use tauri::{LogicalPosition, LogicalSize, Rect, Webview, WebviewUrl, Window};

const SPLIT: f64 = 360.0;
const WIDTH: f64 = 900.0;
const HEIGHT: f64 = 530.0;
const REPORT_PREFIX: &str = "trial:";

fn emit(kind: &str, data: serde_json::Value) {
    let mut stdout = io::stdout().lock();
    let _ = writeln!(stdout, "{}", serde_json::json!({"kind": kind, "data": data}));
    let _ = stdout.flush();
}

fn record_title(view: Webview, title: String) {
    if let Some(json) = title.strip_prefix(REPORT_PREFIX) {
        if let Ok(state) = serde_json::from_str(json) {
            emit(view.label(), state);
        }
    }
}

fn geometry(window: &Window) -> tauri::Result<()> {
    let position = window.inner_position()?;
    let size = window.inner_size()?;
    let scale = window.scale_factor()?;
    let logical = size.to_logical::<f64>(scale);
    emit("geometry", serde_json::json!({
        "x": position.x, "y": position.y, "width": size.width, "height": size.height,
        "logicalWidth": logical.width, "logicalHeight": logical.height, "scale": scale,
    }));
    Ok(())
}

fn attach_resize(window: &Window, local: Webview, site: Webview, split: f64) {
    let win = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::Resized(size) = event {
            let result = (|| -> tauri::Result<()> {
                let size = size.to_logical::<f64>(win.scale_factor()?);
                local.set_bounds(Rect {
                    position: LogicalPosition::new(0.0, 0.0).into(),
                    size: size.into(),
                })?;
                site.set_bounds(Rect {
                    position: LogicalPosition::new(split, 0.0).into(),
                    size: LogicalSize::new((size.width - split).max(1.0), size.height).into(),
                })?;
                geometry(&win)
            })();
            if let Err(error) = result {
                emit("error", serde_json::json!(error.to_string()));
            }
        }
    });
}

#[cfg(target_os = "macos")]
fn snapshot(view: &Webview, filename: &str) -> tauri::Result<()> {
    use std::ffi::{c_char, c_void, CString};
    extern "C" {
        fn trial_snapshot(handle: *mut c_void, filename: *const c_char);
    }
    let path = CString::new(filename).expect("snapshot filename has no nul");
    view.with_webview(move |webview| unsafe { trial_snapshot(webview.inner(), path.as_ptr()) })
}

fn commands(window: Window, _local: Webview, site: Webview) {
    let dispatch = window.clone();
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            let window = window.clone();
            #[cfg(target_os = "macos")]
            let local = _local.clone();
            let site = site.clone();
            let _ = dispatch.run_on_main_thread(move || {
                let result = match line.as_str() {
                    "geometry" => geometry(&window),
                    "focus" => window.set_focus(),
                    "resize" => window.set_size(LogicalSize::new(970.0, 590.0)),
                    "offline" => site.eval("window.__trialOffline?.()"),
                    "offline-fetch" => site.eval("window.__trialOfflineFetch?.()"),
                    "site-bounds" => site.bounds().map(|bounds| {
                        if let Ok(scale) = window.scale_factor() {
                            let position = bounds.position.to_logical::<f64>(scale);
                            let size = bounds.size.to_logical::<f64>(scale);
                            emit("site_bounds", serde_json::json!([position.x, position.y, size.width, size.height]));
                        }
                    }),
                    "quit" => window.close(),
                    #[cfg(target_os = "macos")]
                    line if line.starts_with("snapshot ") => {
                        let view = if line.ends_with("-local.png") { &local } else { &site };
                        snapshot(view, &line[9..])
                    }
                    _ => return,
                };
                if let Err(error) = result {
                    emit("error", serde_json::json!(error.to_string()));
                }
            });
        }
    });
}

fn public_url(url: &tauri::Url) -> serde_json::Value {
    let mut sanitized = url.clone();
    sanitized.set_query(None);
    sanitized.set_fragment(None);
    let _ = sanitized.set_username("");
    let _ = sanitized.set_password(None);
    serde_json::json!({"url": sanitized.as_str(), "hadQuery": url.query().is_some(), "hadFragment": url.fragment().is_some()})
}

fn cloud_builder(url: tauri::Url, proxy: Option<tauri::Url>) -> WebviewBuilder<tauri::Wry> {
    let origin = url.origin();
    let start = Mutex::new(true);
    let public_path = url.path().trim_end_matches('/').to_owned();
    let script = format!(
        "if (location.origin === {}) {{\n{}\n}}",
        serde_json::json!(origin.ascii_serialization()),
        include_str!("../cloud.js")
    );
    let builder = WebviewBuilder::new("site", WebviewUrl::External(url));
    let builder = if let Some(proxy) = proxy { builder.proxy_url(proxy) } else { builder };
    builder
        .initialization_script(script)
        .on_navigation(move |target| {
            let allowed = target.origin() == origin && target.path().trim_end_matches('/') == public_path
                && target.query().is_none();
            emit("navigation_decision", serde_json::json!({"target": public_url(target), "allowed": allowed}));
            if !allowed {
                emit("navigation_blocked", serde_json::json!(true));
            } else {
                let mut first = start.lock().unwrap();
                if *first {
                    *first = false;
                    emit("navigation_started", serde_json::json!(true));
                }
            }
            allowed
        })
        .on_page_load(|_, page| {
            let phase = if matches!(page.event(), PageLoadEvent::Started) { "started" } else { "finished" };
            emit("page_load", serde_json::json!({"target": public_url(page.url()), "phase": phase}));
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_document_title_changed(record_title)
}

fn website_store(builder: WebviewBuilder<tauri::Wry>) -> WebviewBuilder<tauri::Wry> {
    #[cfg(target_os = "macos")]
    if let Ok(store) = std::env::var("TRIAL_STORE") {
        if let Ok(bytes) = <[u8; 16]>::try_from(store.as_bytes()) {
            return builder.data_store_identifier(bytes);
        }
    }
    builder
}

fn handoff(kind: &'static str, url: tauri::Url) {
    emit(kind, serde_json::json!({"interceptedUrl": url.as_str(), "browserLaunched": false}));
}

fn fixture_builder(url: tauri::Url, probe: Option<tauri::Url>) -> WebviewBuilder<tauri::Wry> {
    let same_tab = probe.as_ref().map(|url| url.join("link").unwrap());
    let popup = probe.map(|url| url.join("new-window").unwrap());
    let popup_policy = popup.clone();
    let fixture = url.clone();
    WebviewBuilder::new("site", WebviewUrl::External(url))
        .on_navigation(move |target| {
            if Some(target) == same_tab.as_ref() {
                handoff("external_link", target.clone());
            }
            if Some(target) == popup_policy.as_ref() || target.as_str() == "about:blank" {
                emit("popup_navigation_policy", public_url(target));
                // WKWebView can consult navigation policy before calling its UI delegate.
                return true;
            }
            target == &fixture
        })
        .on_new_window(move |target, _| {
            emit("popup_ui_delegate", public_url(&target));
            if Some(&target) == popup.as_ref() {
                handoff("new_window", target);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(|_, page| {
            if matches!(page.event(), PageLoadEvent::Finished) {
                emit("fixture_loaded", public_url(page.url()));
            }
        })
        .on_document_title_changed(record_title)
        .disable_drag_drop_handler()
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let profile = std::env::var("TRIAL_PROFILE")?;
    let window = WindowBuilder::new(app, "trial")
        .title("Cloud Webview Trial")
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(760.0, 460.0)
        .center()
        .visible(false)
        .build()?;
    let strip = std::env::var_os("TRIAL_ICON_STRIP").is_some();
    let (local_page, split) = if strip {
        // The signed-out page has no dashboard rail. Reserve room for a labeled stand-in.
        ("strip.html", 112.0)
    } else {
        ("index.html", SPLIT)
    };
    let local = window.add_child(
        WebviewBuilder::new("local", WebviewUrl::App(local_page.into()))
            .on_document_title_changed(record_title),
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(WIDTH, HEIGHT),
    )?;
    let url = std::env::var("TRIAL_PAGE")?.parse::<tauri::Url>()?;
    let site = if url.scheme() == "https" {
        let proxy = std::env::var("TRIAL_PROXY").ok().map(|value| value.parse()).transpose()?;
        cloud_builder(url, proxy)
    } else {
        let probe = std::env::var("TRIAL_BROWSER_PROBE").ok().map(|url| url.parse()).transpose()?;
        fixture_builder(url, probe)
    };
    let site = window
        .add_child(
            website_store(site).data_directory(profile.into()),
            LogicalPosition::new(split, 0.0),
            LogicalSize::new(WIDTH - split, HEIGHT),
        )
        .inspect_err(|error| emit("second_view_error", serde_json::json!(error.to_string())))?;
    attach_resize(&window, local.clone(), site.clone(), split);
    window.show()?;
    window.set_focus()?;
    geometry(&window)?;
    commands(window, local, site);
    Ok(())
}

fn main() {
    let engine = if cfg!(target_os = "macos") {
        "WKWebView"
    } else if cfg!(target_os = "windows") {
        "WebView2"
    } else {
        "WebKitGTK"
    };
    let version = wry::webview_version();
    emit("engine", serde_json::json!({
        "name": engine,
        "version": version.as_ref().ok(),
        "versionError": version.err().map(|error| error.to_string()),
    }));
    tauri::Builder::default()
        .setup(setup)
        .run(tauri::generate_context!())
        .expect("could not run the trial window");
}
