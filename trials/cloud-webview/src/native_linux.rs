use crate::{emit, TrialResult};
use serde_json::json;
use webkit2gtk::prelude::*;
use wry::{WebView, WebViewExtUnix};

pub fn attach(view: &WebView) -> TrialResult {
    let view = view.webview();
    view.connect_uri_notify(|view| crate::source(json!({"signal":"notify::uri","url":view.uri().as_deref()})));
    view.connect_load_changed(|view, phase| {
        let status = view.main_resource().and_then(|resource| resource.response()).map(|r| r.status_code());
        emit("native-load", json!({"signal":"load-changed","phase":format!("{phase:?}"),
            "url":view.uri().as_deref(),"status":status}));
    });
    view.connect_load_failed(|_, phase, url, error| {
        emit("native-load", json!({"signal":"load-failed","phase":format!("{phase:?}"),
            "url":url,"domain":error.domain().as_str().to_string(),"error":error.message()}));
        false
    });
    view.connect_close(|_| emit("native-close", json!({"signal":"close"})));
    Ok(())
}
