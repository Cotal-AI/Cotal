use crate::{emit, TrialResult};
use objc2::rc::Retained;
use std::ffi::{c_char, c_void, CStr};
use wry::{WebView, WebViewExtMacOS};

extern "C" {
    fn trial_attach(webview: *const c_void);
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
