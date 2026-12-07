use crate::{emit, title, TrialResult};
use serde_json::json;
use std::{cell::RefCell, path::PathBuf, time::Instant};
use tauri::WebviewWindow as Window;
use wry::{dpi::{LogicalPosition, LogicalSize}, Rect, WebContext, WebView, WebViewBuilder};

const SPLIT: f64 = 360.0;

struct Child {
    view: WebView,
    _context: WebContext,
    #[cfg(windows)]
    host: Option<win_host::Host>,
}

thread_local! {
    static CHILD: RefCell<Option<Child>> = const { RefCell::new(None) };
    #[cfg(target_os = "linux")]
    static FIXED: RefCell<Option<gtk::Fixed>> = const { RefCell::new(None) };
}

fn bounds(window: &Window, offset: f64) -> TrialResult<Rect> {
    let size = window.inner_size()?.to_logical::<f64>(window.scale_factor()?);
    Ok(Rect {
        position: LogicalPosition::new(offset, 0.0).into(),
        size: LogicalSize::new((size.width - SPLIT).max(1.0), size.height.max(1.0)).into(),
    })
}

pub(crate) fn allowed(url: &str) -> bool {
    if matches!(url, "about:blank" | "about:srcdoc") || url.starts_with("data:text/html,") || url.starts_with("blob:http://127.0.0.1:") {
        return true;
    }
    tauri::Url::parse(url).is_ok_and(|url| {
        let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost"));
        let tls = std::env::var("TRIAL_TLS_ORIGIN").is_ok_and(|origin| url.origin().ascii_serialization() == origin);
        loopback && (url.scheme() == "http" || tls) && !url.path().starts_with("/cancel-")
    })
}

fn builder(context: Option<&mut WebContext>) -> WebViewBuilder<'_> {
    let download_root = std::env::var_os("TRIAL_ROOT").map(PathBuf::from);
    let surfaces = std::env::var_os("TRIAL_SURFACES").is_some();
    let builder = context.map(WebViewBuilder::new_with_web_context).unwrap_or_else(WebViewBuilder::new)
        .with_document_title_changed_handler(|value| title("site", value))
        .with_navigation_handler(|url| {
            let allowed = allowed(&url);
            emit("navigation", json!({"url":url,"allowed":allowed}));
            allowed
        })
        .with_on_page_load_handler(|phase, url| {
            let phase = match phase { wry::PageLoadEvent::Started => "started", wry::PageLoadEvent::Finished => "finished" };
            emit("load", json!({"phase":phase,"url":url}));
            if phase == "finished" && std::env::var_os("TRIAL_COOKIE_CALLBACK").is_some()
                && tauri::Url::parse(&url).is_ok_and(|url| url.path() == "/private-native") {
                if let Err(error) = read_cookie("inside", &url) {
                    emit("cookie-driver-error", json!(error.to_string()));
                }
            }
        })
        .with_new_window_req_handler(|url, _| {
            emit("popup", json!({"url":url,"action":"deny"}));
            wry::NewWindowResponse::Deny
        })
        .with_download_started_handler(move |url, path| {
            let allowed = !surfaces && download_root.is_some();
            if allowed {
                if let Some(root) = &download_root { *path = root.join("fixture-download.txt"); }
            }
            emit("download", json!({"url":url,"allowed":allowed}));
            allowed
        });
    let builder = if surfaces {
        builder.with_permission_handler(|kind| {
            emit("permission", json!({"kind":format!("{kind:?}"),"decision":"deny"}));
            wry::PermissionResponse::Deny
        })
    } else { builder };
    #[cfg(windows)]
    let builder = if surfaces {
        use wry::WebViewBuilderExtWindows;
        builder.with_browser_accelerator_keys(false).with_default_context_menus(false)
    } else if std::env::var_os("TRIAL_MENU").is_some() {
        use wry::WebViewBuilderExtWindows;
        builder.with_default_context_menus(true)
    } else { builder };
    #[cfg(target_os = "macos")]
    let builder = crate::native::configure(builder);
    let builder = if std::env::var_os("TRIAL_PRIVATE").is_some() { builder.with_incognito(true) } else { builder };
    let builder = if std::env::var_os("TRIAL_DEVTOOLS_OFF").is_some() {
        emit("devtools-setting", json!({"enabled":false,"debugAssertions":cfg!(debug_assertions)}));
        builder.with_devtools(false)
    } else { builder };
    builder
}

pub fn make(window: &Window, mode: &str, profile: &str) -> TrialResult {
    discard();
    let mut directory = PathBuf::from(std::env::var("TRIAL_PROFILE")?);
    if !profile.is_empty() {
        if !profile.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-') {
            return Err("invalid profile name".into());
        }
        directory.push(profile);
    }
    let mut context = WebContext::new(Some(directory));
    let builder = builder((std::env::var_os("TRIAL_NO_CONTEXT").is_none()).then_some(&mut context));
    #[cfg(windows)]
    let host = if mode == "nested" { Some(win_host::Host::new(window)?) } else { None };
    #[cfg(windows)]
    let view = if let Some(host) = &host {
        host.resize(window)?;
        builder.with_bounds(bounds(window, 0.0)?).build_as_child(host)?
    } else {
        builder.with_bounds(bounds(window, SPLIT)?).build_as_child(window)?
    };
    #[cfg(target_os = "linux")]
    let view = if mode == "gtk" {
        use wry::WebViewBuilderExtUnix;
        let container = fixed(window)?;
        gtk_size(window, &container)?;
        builder.with_bounds(bounds(window, 0.0)?).build_gtk(&container)?
    } else {
        builder.with_bounds(bounds(window, SPLIT)?).build_as_child(window)?
    };
    #[cfg(target_os = "macos")]
    let view = builder.with_bounds(bounds(window, SPLIT)?).build_as_child(window)?;
    let hooks = crate::native::attach(&view);
    emit("native-hooks", json!(hooks.err().map(|error| error.to_string())));
    if std::env::var_os("TRIAL_TLS_ORIGIN").is_some() {
        let tls = crate::native::trust_fixture(&view);
        emit("tls-hook", json!({"registered":tls.is_ok(),"error":tls.err().map(|e| e.to_string())}));
    }
    if std::env::var_os("TRIAL_USER_AGENT").is_some() {
        let ua = crate::native::append_user_agent(&view);
        emit("ua-setting", json!({"ok":ua.is_ok(),"error":ua.err().map(|e| e.to_string())}));
    }
    CHILD.with(|slot| slot.replace(Some(Child { view, _context: context, #[cfg(windows)] host })));
    emit("created", json!({"mode":mode}));
    Ok(())
}

pub fn discard() {
    let old = CHILD.with(|slot| slot.take());
    if old.is_some() {
        drop(old);
        emit("discarded", json!(true));
    }
}

pub fn with_view<T>(f: impl FnOnce(&WebView) -> TrialResult<T>) -> TrialResult<T> {
    CHILD.with(|slot| f(&slot.try_borrow()?.as_ref().ok_or("child view missing")?.view))
}

pub fn read_cookie(scope: &str, url: &str) -> TrialResult {
    with_view(|view| {
        let start = Instant::now();
        emit("cookie-read-start", json!({"scope":scope}));
        let result = view.cookies_for_url(url);
        let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
        match result {
            Ok(cookies) => emit("cookie-read-return", json!({"scope":scope,"elapsedMs":elapsed_ms,
                "present":cookies.iter().any(|cookie| cookie.name() == "__Host-fixture-view" && cookie.value() == "1")})),
            Err(error) => emit("cookie-read-return", json!({"scope":scope,"elapsedMs":elapsed_ms,"error":error.to_string()})),
        }
        Ok(())
    })
}

pub fn resize(window: &Window) -> TrialResult {
    CHILD.with(|slot| {
        if let Ok(child) = slot.try_borrow() {
            if let Some(child) = &*child {
                #[cfg(target_os = "linux")]
                if let Some(container) = FIXED.with(|fixed| fixed.borrow().clone()) {
                    gtk_size(window, &container)?;
                    child.view.set_bounds(bounds(window, 0.0)?)?;
                    return Ok(());
                }
                #[cfg(windows)]
                if let Some(host) = &child.host {
                    host.resize(window)?;
                    child.view.set_bounds(bounds(window, 0.0)?)?;
                    return Ok(());
                }
                child.view.set_bounds(bounds(window, SPLIT)?)?;
            }
        }
        Ok(())
    })
}

#[cfg(target_os = "linux")]
fn gtk_size(window: &Window, fixed: &gtk::Fixed) -> TrialResult {
    use gtk::prelude::*;
    let size = window.inner_size()?.to_logical::<f64>(window.scale_factor()?);
    fixed.set_size_request((size.width - SPLIT).max(1.0).round() as i32, -1);
    Ok(())
}

#[cfg(target_os = "linux")]
fn fixed(window: &Window) -> TrialResult<gtk::Fixed> {
    use gtk::prelude::*;
    FIXED.with(|slot| {
        if let Some(fixed) = &*slot.borrow() { return Ok(fixed.clone()); }
        let native = window.gtk_window()?;
        let local = window.default_vbox()?;
        let layer = gtk::Overlay::new();
        let fixed = gtk::Fixed::new();
        fixed.set_halign(gtk::Align::End);
        fixed.set_valign(gtk::Align::Fill);
        native.remove(&local);
        layer.add(&local);
        layer.add_overlay(&fixed);
        native.add(&layer);
        layer.show_all();
        slot.replace(Some(fixed.clone()));
        Ok(fixed)
    })
}

#[cfg(windows)]
mod win_host;
