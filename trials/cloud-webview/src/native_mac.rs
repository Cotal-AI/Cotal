use crate::{emit, TrialResult};
use objc2::rc::Retained;
use objc2_web_kit::WKWebViewConfiguration;
use serde_json::json;
use std::ffi::{c_char, c_void, CStr};
use wry::{WebView, WebViewBuilder, WebViewBuilderExtDarwin, WebViewBuilderExtMacos, WebViewExtDarwin, WebViewExtMacOS};

extern "C" {
    fn trial_attach(webview: *const c_void);
    fn trial_fullscreen(webview: *const c_void, enabled: i32);
    fn trial_preview(webview: *const c_void);
    fn trial_configuration(store: *const u8) -> *mut WKWebViewConfiguration;
    fn trial_append_user_agent(webview: *const c_void);
    fn trial_content_origin(window: *mut c_void, x: *mut f64, y: *mut f64) -> i32;
}

pub fn content_origin(window: &tauri::WebviewWindow, scale: f64) -> Option<tauri::PhysicalPosition<i32>> {
    let mut x = 0.0;
    let mut y = 0.0;
    let handle = window.ns_window().ok()?;
    (unsafe { trial_content_origin(handle, &mut x, &mut y) } != 0)
        .then(|| tauri::PhysicalPosition::new((x * scale).round() as i32, (y * scale).round() as i32))
}

fn store_id() -> Option<[u8; 16]> {
    std::env::var("TRIAL_STORE").ok().and_then(|id| id.as_bytes().try_into().ok())
}

pub fn configure(builder: WebViewBuilder<'_>) -> WebViewBuilder<'_> {
    let Some(id) = store_id() else { return builder.with_incognito(true); };
    if std::env::var_os("TRIAL_CUSTOM_CONFIGURATION").is_some() {
        let config = unsafe { Retained::from_raw(trial_configuration(id.as_ptr())) }.expect("configuration allocation failed");
        builder.with_webview_configuration(config)
    } else {
        builder.with_data_store_identifier(id)
    }
}

pub fn list_stores() -> TrialResult {
    WebView::fetch_data_store_identifiers(|ids| emit("store-identifiers", json!(ids)))?;
    Ok(())
}

pub fn remove_store() -> TrialResult {
    let id = store_id().ok_or("invalid trial store identifier")?;
    WebView::remove_data_store(&id, |result| emit("store-removed", json!({"ok":result.is_ok(),"error":result.err().map(|e| e.to_string())})));
    Ok(())
}

pub fn trust_fixture(_: &WebView) -> TrialResult {
    if std::env::var_os("TRIAL_TLS_DER").is_none() { return Err("fixture DER certificate missing".into()); }
    Ok(())
}

pub fn append_user_agent(view: &WebView) -> TrialResult {
    unsafe { trial_append_user_agent(Retained::as_ptr(&view.webview()).cast()) };
    Ok(())
}

pub fn preview(view: &WebView) -> TrialResult {
    unsafe { trial_preview(Retained::as_ptr(&view.webview()).cast()) };
    Ok(())
}

pub fn fullscreen(view: &WebView, enabled: bool) -> TrialResult {
    unsafe { trial_fullscreen(Retained::as_ptr(&view.webview()).cast(), i32::from(enabled)) };
    Ok(())
}

pub fn attach(view: &WebView) -> TrialResult {
    unsafe { trial_attach(Retained::as_ptr(&view.webview()).cast()) };
    Ok(())
}

#[no_mangle]
extern "C" fn trial_emit(kind: *const c_char, data: *const c_char) {
    let (kind, data) = unsafe { (CStr::from_ptr(kind), CStr::from_ptr(data)) };
    if let (Ok(kind), Ok(value)) = (kind.to_str(), serde_json::from_slice(data.to_bytes())) {
        if kind == "source" { crate::source(value); } else { emit(kind, value); }
    }
}
