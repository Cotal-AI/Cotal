use crate::{child::allowed, emit, TrialResult};
use serde_json::json;
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::core::{Interface, PWSTR};
use wry::{WebView, WebViewExtWindows};
use std::cell::RefCell;

thread_local! {
    static LOCAL_FOCUS: RefCell<Option<ICoreWebView2Controller>> = const { RefCell::new(None) };
}

pub fn attach_local_focus(controller: ICoreWebView2Controller) {
    let result = focus_listener(&controller, "local");
    emit("focus-hook", json!({"from":"local","error":result.err().map(|e| e.to_string())}));
    LOCAL_FOCUS.with(|slot| slot.replace(Some(controller)));
}

fn focus_listener(controller: &ICoreWebView2Controller, from: &'static str) -> windows::core::Result<()> {
    unsafe {
        controller.add_MoveFocusRequested(&MoveFocusRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()); };
            let mut reason = Default::default();
            args.Reason(&mut reason)?;
            let to = if from == "local" {
                crate::child::with_view(|view| Ok(view.controller())).ok()
            } else {
                LOCAL_FOCUS.with(|slot| slot.borrow().clone())
            };
            let Some(to) = to else { return Ok(()); };
            args.SetHandled(true)?;
            let moved = to.MoveFocus(reason);
            emit("focus-transfer", json!({"from":from,"reason":reason.0,"error":moved.err().map(|e| e.to_string())}));
            Ok(())
        })), &mut 0)
    }
}

fn text(get: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> windows::core::Result<String> {
    let mut value = PWSTR::null();
    get(&mut value)?;
    Ok(take_pwstr(value))
}

pub fn attach(view: &WebView) -> TrialResult {
    let native = view.webview();
    let private_mode = unsafe {
        native.cast::<ICoreWebView2_13>().and_then(|native| native.Profile())
            .and_then(|profile| {
                let mut enabled = Default::default();
                profile.IsInPrivateModeEnabled(&mut enabled)?;
                Ok(enabled.as_bool())
            })
    };
    emit("profile-private-mode", json!({"enabled":private_mode.as_ref().ok(),"error":private_mode.err().map(|e| e.to_string())}));
    if std::env::var_os("TRIAL_REFUSALS").is_some() {
        refusals(&native);
    }
    if std::env::var_os("TRIAL_FOCUS_BRIDGE").is_some() {
        let result = focus_listener(&view.controller(), "site");
        emit("focus-hook", json!({"from":"site","error":result.err().map(|e| e.to_string())}));
    }
    if std::env::var_os("TRIAL_PRIVATE").is_some() {
        let env = view.environment().cast::<ICoreWebView2Environment7>();
        let folder = env.and_then(|env| text(|out| unsafe { env.UserDataFolder(out) }));
        let root = std::env::var("TRIAL_ROOT").unwrap_or_default();
        emit("private-data-folder", json!({"value":folder.as_ref().ok().filter(|v| v.starts_with(&root)),
            "outsideTrialRoot":folder.as_ref().is_ok_and(|v| !v.starts_with(&root)),"error":folder.err().map(|e| e.to_string())}));
    }
    let mut token = 0;
    unsafe {
        if std::env::var_os("TRIAL_CLIENT_CERT").is_some() {
            let result = native.cast::<ICoreWebView2_5>().and_then(|native| {
                native.add_ClientCertificateRequested(&ClientCertificateRequestedEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        args.SetCancel(true)?;
                        emit("client-certificate", json!({"signal":"ClientCertificateRequested","cancelled":true}));
                    }
                    Ok(())
                })), &mut token)
            });
            emit("client-certificate-hook", json!({"error":result.err().map(|e| e.to_string())}));
        }
        native.add_SourceChanged(&SourceChangedEventHandler::create(Box::new(|sender, args| {
            if let (Some(sender), Some(args)) = (sender, args) {
                let mut new_document = Default::default();
                args.IsNewDocument(&mut new_document)?;
                crate::source(json!({"signal":"SourceChanged","url":text(|out| sender.Source(out))?,
                    "newDocument":new_document.as_bool()}));
            }
            Ok(())
        })), &mut token)?;
        emit("source-hook", json!({"signal":"SourceChanged"}));
        native.add_NavigationStarting(&NavigationStartingEventHandler::create(Box::new(|_, args| starting("main", args))), &mut token)?;
        native.add_FrameNavigationStarting(&NavigationStartingEventHandler::create(Box::new(|_, args| starting("frame", args))), &mut token)?;
        native.add_NavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(|sender, args| completed("main", sender, args))), &mut token)?;
        native.add_FrameNavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(|sender, args| completed("frame", sender, args))), &mut token)?;
        native.cast::<ICoreWebView2_2>()?.add_DOMContentLoaded(&DOMContentLoadedEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut id = 0;
                args.NavigationId(&mut id)?;
                emit("native-load", json!({"signal":"DOMContentLoaded","id":id}));
            }
            Ok(())
        })), &mut token)?;
        native.add_HistoryChanged(&HistoryChangedEventHandler::create(Box::new(|sender, _| {
            if let Some(sender) = sender {
                let mut back = Default::default();
                let mut forward = Default::default();
                sender.CanGoBack(&mut back)?;
                sender.CanGoForward(&mut forward)?;
                emit("native-load", json!({"signal":"HistoryChanged","canGoBack":back.as_bool(),"canGoForward":forward.as_bool()}));
            }
            Ok(())
        })), &mut token)?;
        native.add_ContentLoading(&ContentLoadingEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                let mut id = 0;
                let mut error = Default::default();
                args.NavigationId(&mut id)?;
                args.IsErrorPage(&mut error)?;
                emit("native-load", json!({"signal":"ContentLoading","id":id,"errorPage":error.as_bool()}));
                if !error.as_bool() { emit("native-commit", json!({"signal":"ContentLoading","id":id})); }
            }
            Ok(())
        })), &mut token)?;
        let hwnd = view.hwnd();
        native.add_WindowCloseRequested(&WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
            let exists = windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(hwnd)).as_bool();
            emit("native-close", json!({"signal":"WindowCloseRequested","childWindowExistsAtCallback":exists}));
            Ok(())
        })), &mut token)?;
    }
    if std::env::var_os("TRIAL_SURFACES").is_some() {
        let screen = screen_capture(&native);
        emit("screen-capture-hook", json!({"registered":screen.is_ok(),"error":screen.err().map(|e| e.to_string())}));
        unsafe {
            native.add_ContainsFullScreenElementChanged(&ContainsFullScreenElementChangedEventHandler::create(Box::new(|sender, _| {
                if let Some(sender) = sender {
                    let mut contains = Default::default();
                    sender.ContainsFullScreenElement(&mut contains)?;
                    emit("native-fullscreen", json!({"containsFullScreenElement":contains.as_bool()}));
                }
                Ok(())
            })), &mut token)?;
        }
    }
    if std::env::var_os("TRIAL_MENU").is_some() {
        unsafe {
            native.cast::<ICoreWebView2_11>()?.add_ContextMenuRequested(
                &ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args { emit("context-menu", menu_items(&args.MenuItems()?)?); }
                    Ok(())
                })), &mut token)?;
        }
    }
    Ok(())
}

pub fn child_exists(view: &WebView) {
    let exists = unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(view.hwnd())) }.as_bool();
    emit("child-exists", json!({"nativeWindowExists":exists}));
}

fn refusals(native: &ICoreWebView2) {
    unsafe {
        let auth = native.cast::<ICoreWebView2_10>().and_then(|native| {
            native.add_BasicAuthenticationRequested(&BasicAuthenticationRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    args.SetCancel(true)?;
                    emit("refusal", json!({"signal":"BasicAuthenticationRequested","cancelled":true}));
                }
                Ok(())
            })), &mut 0)
        });
        emit("refusal-hook", json!({"signal":"BasicAuthenticationRequested","error":auth.err().map(|e| e.to_string())}));
        let menu = native.Settings().and_then(|settings| settings.SetAreDefaultContextMenusEnabled(false));
        emit("refusal-hook", json!({"setting":"AreDefaultContextMenusEnabled","value":false,"error":menu.err().map(|e| e.to_string())}));
        let region = native.Settings().and_then(|settings| settings.cast::<ICoreWebView2Settings9>())
            .and_then(|settings| settings.SetIsNonClientRegionSupportEnabled(false));
        emit("refusal-hook", json!({"setting":"IsNonClientRegionSupportEnabled","value":false,"error":region.err().map(|e| e.to_string())}));
    }
}

fn menu_items(items: &ICoreWebView2ContextMenuItemCollection) -> windows::core::Result<serde_json::Value> {
    let mut count = 0;
    unsafe { items.Count(&mut count)?; }
    let mut entries = Vec::new();
    for index in 0..count {
        unsafe {
            let item = items.GetValueAtIndex(index)?;
            let mut kind = Default::default();
            let mut enabled = Default::default();
            item.Kind(&mut kind)?;
            item.IsEnabled(&mut enabled)?;
            let children = if kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SUBMENU {
                menu_items(&item.Children()?)?
            } else { json!([]) };
            let separator = kind == COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR;
            entries.push(json!({"label":text(|out| item.Label(out)).ok(),"name":text(|out| item.Name(out)).ok(),
                "enabled":enabled.as_bool(),"separator":separator,"children":children}));
        }
    }
    Ok(json!(entries))
}

fn screen_capture(native: &ICoreWebView2) -> windows::core::Result<()> {
    let native = native.cast::<ICoreWebView2_27>()?;
    unsafe {
        native.add_ScreenCaptureStarting(&ScreenCaptureStartingEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                args.SetCancel(true)?;
                emit("permission", json!({"kind":"ScreenCaptureStarting","decision":"cancel"}));
            }
            Ok(())
        })), &mut 0)
    }
}

pub fn fullscreen(_: &WebView, _: bool) -> TrialResult {
    Err("not measurable here: WebView2 exposes ContainsFullScreenElementChanged but no element fullscreen setting".into())
}

pub fn preview(_: &WebView) -> TrialResult { Err("macOS-only link preview probe".into()) }

pub fn trust_fixture(view: &WebView) -> TrialResult {
    let expected = std::fs::read_to_string(std::env::var("TRIAL_TLS_PEM")?)?;
    let origin = std::env::var("TRIAL_TLS_ORIGIN")?;
    let native = view.webview().cast::<ICoreWebView2_14>()?;
    unsafe {
        native.add_ServerCertificateErrorDetected(&ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let url = text(|out| args.RequestUri(out))?;
                let cert = args.ServerCertificate()?;
                let actual = text(|out| cert.ToPemEncoding(out))?;
                let matched = tauri::Url::parse(&url).is_ok_and(|url| url.origin().ascii_serialization() == origin)
                    && actual.split_whitespace().eq(expected.split_whitespace());
                args.SetAction(if matched { COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW }
                    else { COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL })?;
                emit("tls-trust", json!({"matched":matched,"url":url}));
            }
            Ok(())
        })), &mut 0)?;
    }
    Ok(())
}

pub fn append_user_agent(view: &WebView) -> TrialResult {
    let settings = unsafe { view.webview().Settings()? }.cast::<ICoreWebView2Settings2>()?;
    let original = text(|out| unsafe { settings.UserAgent(out) })?;
    let agent = windows::core::HSTRING::from(format!("{original} FixtureProbe/1"));
    unsafe { settings.SetUserAgent(&agent)?; }
    emit("ua-ready", json!({"ok":true}));
    Ok(())
}

fn starting(scope: &str, args: Option<ICoreWebView2NavigationStartingEventArgs>) -> windows::core::Result<()> {
    if let Some(args) = args {
        unsafe {
            let url = text(|out| args.Uri(out))?;
            let mut id = 0;
            let mut redirected = Default::default();
            let mut user = Default::default();
            let mut cancel = Default::default();
            args.NavigationId(&mut id)?;
            args.IsRedirected(&mut redirected)?;
            args.IsUserInitiated(&mut user)?;
            if scope == "frame" && !allowed(&url) { args.SetCancel(true)?; }
            args.Cancel(&mut cancel)?;
            emit("native-load", json!({"signal":"NavigationStarting","scope":scope,"id":id,"url":url,
                "redirected":redirected.as_bool(),"userInitiated":user.as_bool(),"cancel":cancel.as_bool()}));
        }
    }
    Ok(())
}

fn completed(scope: &str, sender: Option<ICoreWebView2>, args: Option<ICoreWebView2NavigationCompletedEventArgs>) -> windows::core::Result<()> {
    if let Some(args) = args {
        unsafe {
            let mut id = 0;
            let mut success = Default::default();
            let mut error = Default::default();
            let mut status = 0;
            args.NavigationId(&mut id)?;
            args.IsSuccess(&mut success)?;
            args.WebErrorStatus(&mut error)?;
            let http = args.cast::<ICoreWebView2NavigationCompletedEventArgs2>()
                .and_then(|args| args.HttpStatusCode(&mut status)).ok().map(|_| status);
            let url = sender.and_then(|sender| text(|out| sender.Source(out)).ok());
            emit("native-load", json!({"signal":"NavigationCompleted","scope":scope,"id":id,
                "currentTopUrl":url,"success":success.as_bool(),"webErrorStatus":error.0,"httpStatus":http}));
        }
    }
    Ok(())
}
