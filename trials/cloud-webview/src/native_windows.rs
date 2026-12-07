use crate::{child::allowed, emit, TrialResult};
use serde_json::json;
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::core::{Interface, PWSTR};
use wry::{WebView, WebViewExtWindows};

fn text(get: impl FnOnce(*mut PWSTR) -> windows::core::Result<()>) -> windows::core::Result<String> {
    let mut value = PWSTR::null();
    get(&mut value)?;
    Ok(take_pwstr(value))
}

pub fn attach(view: &WebView) -> TrialResult {
    let native = view.webview();
    let mut token = 0;
    unsafe {
        native.add_SourceChanged(&SourceChangedEventHandler::create(Box::new(|sender, args| {
            if let (Some(sender), Some(args)) = (sender, args) {
                let mut new_document = Default::default();
                args.IsNewDocument(&mut new_document)?;
                crate::source(json!({"signal":"SourceChanged","url":text(|out| sender.Source(out))?,
                    "newDocument":new_document.as_bool()}));
            }
            Ok(())
        })), &mut token)?;
        native.add_NavigationStarting(&NavigationStartingEventHandler::create(Box::new(|_, args| starting("main", args))), &mut token)?;
        native.add_FrameNavigationStarting(&NavigationStartingEventHandler::create(Box::new(|_, args| starting("frame", args))), &mut token)?;
        native.add_NavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(|sender, args| completed("main", sender, args))), &mut token)?;
        native.add_FrameNavigationCompleted(&NavigationCompletedEventHandler::create(Box::new(|sender, args| completed("frame", sender, args))), &mut token)?;
        native.add_DOMContentLoaded(&DOMContentLoadedEventHandler::create(Box::new(|_, args| {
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
            }
            Ok(())
        })), &mut token)?;
        native.add_WindowCloseRequested(&WindowCloseRequestedEventHandler::create(Box::new(|_, _| {
            emit("native-close", json!({"signal":"WindowCloseRequested"}));
            Ok(())
        })), &mut token)?;
    }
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
