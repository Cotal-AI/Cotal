use crate::{emit, TrialResult};
use serde_json::json;
use webkit2gtk::{ContextMenuExt, ContextMenuItemExt, SettingsExt, URIResponseExt, WebContextExt, WebResourceExt, WebViewExt};
use wry::{WebView, WebViewExtUnix};
use webkit2gtk::AuthenticationRequestExt;
use gtk::prelude::WidgetExt;

pub fn attach(view: &WebView) -> TrialResult {
    let view = view.webview();
    view.connect_destroy(|_| emit("native-destroy", json!({"signal":"GtkWidget::destroy"})));
    if std::env::var_os("TRIAL_CLIENT_CERT").is_some() {
        view.connect_authenticate(|_, request| {
            emit("client-certificate", json!({"scheme":format!("{:?}", request.scheme())}));
            request.cancel();
            true
        });
    }
    if std::env::var_os("TRIAL_REFUSALS").is_some() {
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_fullscreen(false);
            emit("refusal-hook", json!({"setting":"enable-fullscreen","value":false}));
        }
        view.connect_authenticate(|_, request| {
            request.cancel();
            emit("refusal", json!({"signal":"authenticate","cancelled":true,"claimed":true}));
            true
        });
        view.connect_enter_fullscreen(|_| {
            emit("refusal", json!({"signal":"enter-fullscreen","claimed":true}));
            true
        });
        view.connect_context_menu(|_, _, _, _| {
            emit("refusal", json!({"signal":"context-menu","claimed":true}));
            true
        });
    }
    view.connect_uri_notify(|view| crate::source(json!({"signal":"notify::uri","url":view.uri().map(|uri| uri.to_string())})));
    emit("source-hook", json!({"signal":"notify::uri"}));
    view.connect_load_changed(|view, phase| {
        let status = view.main_resource().and_then(|resource| resource.response()).map(|r| r.status_code());
        emit("native-load", json!({"signal":"load-changed","phase":format!("{phase:?}"),
            "url":view.uri().map(|uri| uri.to_string()),"status":status}));
        if phase == webkit2gtk::LoadEvent::Committed {
            emit("native-commit", json!({"signal":"load-changed::Committed","url":view.uri().map(|uri| uri.to_string())}));
        }
    });
    view.connect_load_failed(|_, phase, url, error| {
        let code = unsafe { (*error.as_ptr()).code };
        emit("native-load", json!({"signal":"load-failed","phase":format!("{phase:?}"),
            "url":url,"domain":error.domain().as_str().to_string(),"code":code,"error":error.message()}));
        false
    });
    view.connect_close(|_| emit("native-close", json!({"signal":"close"})));
    if std::env::var_os("TRIAL_SURFACES").is_some() {
        view.connect_enter_fullscreen(|_| { emit("native-fullscreen", json!("enter-fullscreen")); false });
        view.connect_leave_fullscreen(|_| { emit("native-fullscreen", json!("leave-fullscreen")); false });
        view.connect_run_file_chooser(|_, _| { emit("native-surface", json!({"signal":"run-file-chooser"})); false });
        view.connect_script_dialog(|_, dialog| {
            emit("native-surface", json!({"signal":"script-dialog","type":format!("{:?}", dialog.dialog_type())}));
            false
        });
    }
    if std::env::var_os("TRIAL_MENU").is_some() {
        view.connect_context_menu(|_, menu, _, _| {
            emit("context-menu", menu_items(menu));
            false
        });
    }
    Ok(())
}

fn menu_items(menu: &webkit2gtk::ContextMenu) -> serde_json::Value {
    use webkit2gtk::gio::prelude::ActionExt;
    json!(menu.items().into_iter().map(|item| {
        let action = item.gaction();
        json!({"name": format!("{:?}", item.stock_action()),
            "action": action.as_ref().map(|a| a.name().to_string()),
            "enabled": action.is_none_or(|a| a.is_enabled()), "separator": item.is_separator(),
            "children": item.submenu().map(|menu| menu_items(&menu)).unwrap_or_else(|| json!([]))})
    }).collect::<Vec<_>>())
}

pub fn fullscreen(view: &WebView, enabled: bool) -> TrialResult {
    let settings = WebViewExt::settings(&view.webview()).ok_or("WebKitGTK settings missing")?;
    settings.set_enable_fullscreen(enabled);
    Ok(())
}

pub fn preview(_: &WebView) -> TrialResult { Err("macOS-only link preview probe".into()) }

pub fn trust_fixture(view: &WebView) -> TrialResult {
    let cert = webkit2gtk::gio::TlsCertificate::from_file(std::env::var("TRIAL_TLS_PEM")?)?;
    let context = view.webview().context().ok_or("WebKitGTK web context missing")?;
    let origin = tauri::Url::parse(&std::env::var("TRIAL_TLS_ORIGIN")?)?;
    let host = origin.host_str().ok_or("fixture TLS host missing")?;
    context.allow_tls_certificate_for_host(&cert, host);
    Ok(())
}

pub fn append_user_agent(view: &WebView) -> TrialResult {
    let settings = WebViewExt::settings(&view.webview()).ok_or("WebKitGTK settings missing")?;
    let original = settings.user_agent().ok_or("WebKitGTK user agent missing")?;
    settings.set_user_agent(Some(&format!("{original} FixtureProbe/1")));
    emit("ua-ready", json!({"ok":true}));
    Ok(())
}
