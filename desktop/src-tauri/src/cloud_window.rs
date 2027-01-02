//! Cotal Cloud's pages in a window of their own, signed in as the person who is signed in on this computer.
//!
//! The page comes from the web, so this window gets nothing of the app. No permission names it, and `main_window_only` refuses its
//! commands before they are looked up. Its cookies and storage are private to it and go with it. The saved sign-in stays with a small
//! program (`bin/daemon/cloud-view-code.ts`), which answers with a code that works once. Only this file sees that code, and the page it opens.
use crate::{app, app_activity::{Activity, Request}, cloud_pages::{self, Change, Changes, Go, Next, Pace, Visit, Why}, full_access::review, running_requests::{self, RunningRequests}};
use serde_json::{json, Value};
use std::{pin::pin, sync::{Mutex, MutexGuard}, time::{Duration, Instant}};
use tauri::{
    ipc::Invoke, plugin::Plugin, webview::{DownloadEvent, NewWindowResponse, PageLoadEvent, PermissionResponse, PlatformWebview},
    AppHandle, Emitter, Manager, RunEvent, Runtime, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent, Wry,
};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

/// For the program that gets the code. Cotal Cloud has 8 s of it, and on Windows the program first asks the system who started it.
const CODE: Duration = Duration::from_secs(40);
/// From the code to the page.
const ARRIVES: Duration = Duration::from_secs(30);

pub(crate) struct CloudWindow { open: Mutex<Open>, changes: Changes }
struct Open {
    /// Every window has a number of its own, so what an earlier one still says is about no later one.
    number: u64,
    visit: Option<Visit>,
    /// Who waits for the page.
    waits: Option<oneshot::Sender<Result<(), Value>>>,
    browser: Pace,
    sign_in: Pace,
}

impl Default for CloudWindow {
    fn default() -> Self { Self { open: Mutex::new(Open { number: 0, visit: None, waits: None, browser: Pace::browser(), sign_in: Pace::sign_in() }), changes: Changes::default() } }
}

impl Open {
    fn is(&self, number: u64) -> bool { self.number == number && self.visit.is_some() }
    fn end(&mut self) { self.visit = None; self.waits = None; }
}

fn open(app: &AppHandle) -> MutexGuard<'_, Open> { app.state::<CloudWindow>().inner().open.lock().unwrap_or_else(std::sync::PoisonError::into_inner) }
/// From now on somebody may be signing in to Cotal Cloud here, or out. Until this is dropped no window is opened for it.
pub(crate) fn changing(app: &AppHandle) -> Change { app.state::<CloudWindow>().changes.begin() }
fn label(number: u64) -> String { format!("cloud-{number}") }
/// The window, as long as nobody closed it and no later one took its place.
fn window(app: &AppHandle, number: u64) -> Option<WebviewWindow> { if open(app).is(number) { app.get_webview_window(&label(number)) } else { None } }

fn refused(code: &str, message: &str) -> Value { json!({"v":1,"event":"result","ok":false,"error":{"code":code,"message":message}}) }
fn failed(message: &str) -> Value { refused("OPERATION_FAILED", message) }
fn words(why: Why) -> Value {
    failed(match why {
        Why::Refused => "Cotal Cloud didn't take this app's sign-in code. Try again.",
        Why::SignedOut => "Cotal Cloud ended this sign-in at once. Try again, or open it in your browser.",
        Why::Foreign => "Another site took the place of Cotal Cloud's page, so Cotal closed the window.",
    })
}

/// Opens Cotal Cloud at `url`, or brings its window forward. `id` is the window's own number for this, which `cancel_request` names.
/// While somebody is signing in or out it only waits for the end of that, and answers that nothing was opened. The window then reads whose
/// sign-in is here before it asks again.
#[tauri::command]
pub(crate) async fn open_cloud(app: AppHandle, running: State<'_, RunningRequests>, id: u32, url: String) -> Result<Value, String> {
    let wanted = Url::parse(&url).ok().filter(|url| cloud_pages::page(url) == cloud_pages::Page::Cloud).ok_or("This page isn't Cotal Cloud's.")?;
    let mut stop = running.begin(Some(id))?;
    // The program gets none of these variables, so the app looks itself.
    if crate::in_agent_session(|key| std::env::var_os(key)) {
        return Ok(refused("USAGE_INVALID", "Cotal was opened from an agent's session, so it doesn't use your sign-in for this. Quit Cotal and open it yourself."));
    }
    let answer = |opened: bool| json!({"v":1,"event":"result","ok":true,"result":{"opened":opened}});
    let cloud = app.state::<CloudWindow>();
    match running_requests::unless_stopped(pin!(cloud.changes.over()), &mut stop).await {
        None => return Ok(running_requests::stopped()),
        Some(true) => return Ok(answer(false)),
        Some(false) => {}
    }
    let opened = running_requests::unless_stopped(pin!(bring(&app, wanted)), &mut stop).await.unwrap_or_else(|| Err(running_requests::stopped()));
    Ok(match opened {
        Ok(()) => answer(true),
        Err(refusal) => { close(&app); refusal }
    })
}

/// The person signed out, or in to another account.
#[tauri::command]
pub(crate) fn close_cloud(app: AppHandle) { close(&app); }

pub(crate) fn close(app: &AppHandle) {
    let number = { let mut open = open(app); open.end(); open.number };
    if let Some(window) = app.get_webview_window(&label(number)) { let _ = window.destroy(); }
}

pub(crate) fn is_open(app: &AppHandle) -> bool { open(app).visit.is_some() }

async fn bring(app: &AppHandle, wanted: Url) -> Result<(), Value> {
    let there = { let open = open(app); matches!(open.visit, Some(Visit::There)).then_some(open.number) };
    if let Some((number, window)) = there.and_then(|number| Some((number, window(app, number)?))) {
        // An address that names a space is about that space. Otherwise the person goes on where they were.
        if wanted.query().is_some() { let _ = window.navigate(wanted); }
        return show(app, number);
    }
    close(app);
    let number = { let mut open = open(app); open.number += 1; open.visit = Some(Visit::Waiting); open.number };
    let window = build(app, number).map_err(|_| failed("This computer couldn't open a window for it."))?;
    // Read from the system itself, because what was asked for is not always what it does. Nothing is loaded until then.
    if on_view(&window, |view| system::forgets(&view)).await != Some(true) {
        return Err(refused("CLOUD_VIEW_NOT_PRIVATE", "Cotal couldn't confirm that its own window forgets your sign-in when it closes."));
    }
    enter(app, number, wanted).await?;
    show(app, number)
}

fn build(app: &AppHandle, number: u64) -> tauri::Result<WebviewWindow> {
    let (goes, links, pages) = (app.clone(), app.clone(), app.clone());
    let builder = WebviewWindowBuilder::new(app, label(number), WebviewUrl::External(Url::parse("about:blank").expect("the empty page")))
        .title("Cotal Cloud")
        .inner_size(1180.0, 800.0)
        .min_inner_size(560.0, 480.0)
        .center()
        .visible(false)
        .background_color(tauri::window::Color(255, 252, 238, 255))
        .incognito(true)
        .devtools(false)
        .general_autofill_enabled(false)
        .zoom_hotkeys_enabled(true)
        // The page gets what is dropped on it, as in a browser.
        .disable_drag_drop_handler()
        .on_navigation(move |url| match cloud_pages::go(url) {
            Go::Here => true,
            Go::Browser => { let _ = hand_over(&goes, url); false }
            Go::File => { no_file(&goes, number); false }
            Go::Nowhere => false,
        })
        .on_new_window(move |url, _| { if cloud_pages::for_the_browser(&url) { let _ = hand_over(&links, &url); } NewWindowResponse::Deny })
        .on_download(move |view, event| { if let DownloadEvent::Requested { .. } = event { no_file(view.app_handle(), number); } false })
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_page_load(move |_, load| paged(&pages, number, load.event(), load.url()));
    #[cfg(target_os = "macos")]
    let builder = builder.allow_link_preview(false);
    #[cfg(windows)]
    let builder = builder.data_directory(app.path().app_local_data_dir()?.join("cloud-view"));
    builder.build()
}

/// One address a second at most, so that no page can fill the browser. Answers whether it opened there.
fn hand_over(app: &AppHandle, url: &Url) -> bool {
    if !open(app).browser.admit(Instant::now()) { return false; }
    let opened = app.opener().open_url(url.as_str(), None::<&str>).is_ok();
    if !opened { let _ = app.emit_to("main", "desktop-presence-error", "A link of Cotal Cloud couldn't be opened, because your browser didn't start."); }
    opened
}

/// This window saves no file. The page that has it opens in the person's browser, which does, and the main window says why.
fn no_file(app: &AppHandle, number: u64) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(at) = window(&app, number).and_then(|window| window.url().ok()).filter(|at| cloud_pages::page(at) == cloud_pages::Page::Cloud) else { return };
        if hand_over(&app, &at) { let _ = app.emit_to("main", "desktop-close-explained", "Cotal Cloud's window in the app doesn't save files yet, so this page opened in your browser. Download the file there."); }
    });
}

/// Signs the window in and waits for the page that was asked for.
async fn enter(app: &AppHandle, number: u64, wanted: Url) -> Result<(), Value> {
    let _working = working(app).map_err(|reason| failed(&reason))?;
    let code = code(app).await?;
    let window = window(app, number).ok_or_else(running_requests::stopped)?;
    let (waits, arrives) = oneshot::channel();
    { let mut open = open(app); open.visit = Some(Visit::enter(wanted)); open.waits = Some(waits); }
    let address = cloud_pages::sign_in(&code);
    if on_view(&window, move |view| system::load(&view, &address)).await != Some(true) { return Err(failed("This computer couldn't load a page in Cotal's own window.")); }
    match tokio::time::timeout(ARRIVES, arrives).await {
        Ok(arrived) => arrived.unwrap_or_else(|_| Err(running_requests::stopped())),
        Err(_) => Err(failed("Cotal Cloud's page didn't come in time. Check your connection, then try again.")),
    }
}

/// An update waits for this like for any other request.
fn working(app: &AppHandle) -> Result<Request, String> {
    let activity = app.state::<Activity>();
    #[cfg(feature = "updater-e2e")]
    let request = activity.request("cloud");
    #[cfg(not(feature = "updater-e2e"))]
    let request = activity.request();
    request
}

async fn code(app: &AppHandle) -> Result<String, Value> {
    let runtime = app::packaged_runtime(app).map_err(|reason| failed(&reason))??;
    let entry = runtime.join("dist").join("daemon").join("cloud-view-code.js");
    let (mut says, program) = app::packaged_node(app).map_err(|reason| failed(&reason))?
        .arg(entry.as_os_str())
        .spawn()
        .map_err(|_| failed("Part of Cotal couldn't start. Quit Cotal and open it again."))?;
    #[cfg(windows)]
    app::bridge_job::adopt(program.pid());
    let said = tokio::time::timeout(CODE, review::frame(&mut says)).await.ok().flatten();
    let _ = program.kill();
    let said = said.ok_or_else(|| failed("Cotal couldn't ask Cotal Cloud for a sign-in code. Try again."))?;
    if said["ok"] != true { return Err(said); }
    said["result"]["code"].as_str().filter(|code| cloud_pages::is_code(code)).map(String::from).ok_or_else(|| failed("Cotal's own program gave an answer that this app doesn't know."))
}

/// What the page says about itself by its address. The window is changed a moment later, outside its own event.
fn paged(app: &AppHandle, number: u64, event: PageLoadEvent, at: &Url) {
    let (next, waits) = {
        let mut open = open(app);
        if !open.is(number) { return; }
        let Some(visit) = open.visit.as_mut() else { return };
        let next = match event { PageLoadEvent::Started => visit.arrived(at), PageLoadEvent::Finished => visit.loaded() };
        let waits = if matches!(next, Next::Show | Next::Leave(_)) { open.waits.take() } else { None };
        (next, waits)
    };
    let app = app.clone();
    match (next, waits) {
        (Next::Stay, _) => {}
        (Next::Show, waits) => { if let Some(waits) = waits { let _ = waits.send(Ok(())); } }
        (Next::Leave(why), Some(waits)) => { let _ = waits.send(Err(words(why))); }
        (Next::Leave(why), None) => { tauri::async_runtime::spawn(async move { give_up(&app, number, words(why)) }); }
        (Next::GoTo(url), _) => { tauri::async_runtime::spawn(async move { if let Some(window) = window(&app, number) { let _ = window.navigate(url); } }); }
        (Next::SignInAgain(back), _) => { tauri::async_runtime::spawn(async move { sign_in_again(&app, number, back).await }); }
    }
}

/// The sign-in of this window ended while the computer's own one may still stand. The page says "Signing you in again…" until then.
async fn sign_in_again(app: &AppHandle, number: u64, back: Url) {
    let admitted = open(app).sign_in.admit(Instant::now());
    let entered = if admitted { enter(app, number, back).await } else { Err(failed("Cotal Cloud ended this sign-in several times just now. Wait a minute, then open it again.")) };
    if let Err(refusal) = entered { give_up(app, number, refusal); }
}

/// The window closes, and the main one says why.
fn give_up(app: &AppHandle, number: u64, refusal: Value) {
    if !open(app).is(number) { return; }
    close(app);
    app::show(app);
    let _ = app.emit_to("main", "desktop-cloud-closed", refusal);
}

fn show(app: &AppHandle, number: u64) -> Result<(), Value> {
    let window = window(app, number).ok_or_else(running_requests::stopped)?;
    let mut shown = Ok(());
    app.state::<Activity>().show(|| {
        shown = (|| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Regular)?;
            window.show()?;
            window.unminimize()?;
            window.set_focus()
        })();
    }).map_err(|reason| failed(&reason))?;
    shown.map_err(|_| failed("This computer couldn't show the window for it."))
}

/// What happens to this window. It closes like any other one, and nothing of it stays.
pub(crate) fn event(window: &Window, event: &WindowEvent) {
    if !matches!(event, WindowEvent::Destroyed) { return; }
    let app = window.app_handle();
    { let mut open = open(app); if label(open.number) == window.label() { open.end(); } }
    // Without a window Cotal stays in the menu bar, as when the main one is closed.
    #[cfg(target_os = "macos")]
    if !is_open(app) && app.get_webview_window("main").is_some_and(|main| matches!(main.is_visible(), Ok(false))) {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
}

/// Runs something with the system's own web view, and answers what it said, or `None` when the window is gone.
async fn on_view<T: Send + 'static>(window: &WebviewWindow, look: impl FnOnce(PlatformWebview) -> T + Send + 'static) -> Option<T> {
    let (says, said) = oneshot::channel();
    window.with_webview(move |view| { let _ = says.send(look(view)); }).ok()?;
    said.await.ok()
}

/// The two things that Tauri has no words for: whether the view keeps anything, and a page load with a header. Cotal Cloud takes a code only
/// from a load with this header, which no link and no other site can send.
#[cfg(target_os = "linux")]
mod system {
    use webkit2gtk::{URIRequest, URIRequestExt, WebViewExt};
    pub(super) fn forgets(view: &super::PlatformWebview) -> bool { view.inner().is_ephemeral() }
    pub(super) fn load(view: &super::PlatformWebview, url: &str) -> bool {
        let request = URIRequest::builder().uri(url).build();
        let Some(headers) = request.http_headers() else { return false };
        headers.append("x-cotal-app", "1");
        view.inner().load_request(&request);
        true
    }
}
#[cfg(target_os = "macos")]
mod system {
    use objc2_foundation::{NSMutableURLRequest, NSString, NSURL};
    use objc2_web_kit::WKWebView;
    /// Tauri calls this on the main thread, with a view that lives for the call.
    fn of(view: &super::PlatformWebview) -> &WKWebView { unsafe { &*view.inner().cast::<WKWebView>() } }
    pub(super) fn forgets(view: &super::PlatformWebview) -> bool { unsafe { !of(view).configuration().websiteDataStore().isPersistent() } }
    pub(super) fn load(view: &super::PlatformWebview, url: &str) -> bool {
        let Some(url) = NSURL::URLWithString(&NSString::from_str(url)) else { return false };
        let request = NSMutableURLRequest::requestWithURL(&url);
        request.setValue_forHTTPHeaderField(Some(&NSString::from_str("1")), &NSString::from_str("x-cotal-app"));
        unsafe { of(view).loadRequest(&request) }.is_some()
    }
}
#[cfg(windows)]
mod system {
    use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment2, ICoreWebView2_13, ICoreWebView2_2};
    use windows::core::{w, Interface, Result, BOOL, HSTRING};
    pub(super) fn forgets(view: &super::PlatformWebview) -> bool {
        let read = || -> Result<bool> { unsafe {
            let mut on = BOOL(0);
            view.controller().CoreWebView2()?.cast::<ICoreWebView2_13>()?.Profile()?.IsInPrivateModeEnabled(&mut on)?;
            Ok(on.as_bool())
        } };
        read().unwrap_or(false)
    }
    pub(super) fn load(view: &super::PlatformWebview, url: &str) -> bool {
        let load = || -> Result<()> { unsafe {
            let request = view.environment().cast::<ICoreWebView2Environment2>()?.CreateWebResourceRequest(&HSTRING::from(url), w!("GET"), None, w!("x-cotal-app: 1"))?;
            view.controller().CoreWebView2()?.cast::<ICoreWebView2_2>()?.NavigateWithWebResourceRequest(&request)
        } };
        load().is_ok()
    }
}

/// Commands are for the main window. Its permissions say so too. This also holds for a command that nobody lists there.
pub(crate) fn main_window_only(commands: impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if invoke.message.webview_ref().label() == "main" { return commands(invoke); }
        invoke.resolver.reject("Only Cotal's main window can do this.");
        true
    }
}

/// A plugin that the app uses from its own code, without the script it puts into every page. The shell's one takes each click on a link that
/// wants a window of its own and asks for a command that no page here has, so those links of Cotal Cloud would do nothing.
pub(crate) struct WithoutPageScript<P>(pub(crate) P);
impl<R: Runtime, P: Plugin<R>> Plugin<R> for WithoutPageScript<P> {
    fn name(&self) -> &'static str { self.0.name() }
    fn initialize(&mut self, app: &AppHandle<R>, config: Value) -> Result<(), Box<dyn std::error::Error>> { self.0.initialize(app, config) }
    fn on_event(&mut self, app: &AppHandle<R>, event: &RunEvent) { self.0.on_event(app, event); }
    fn extend_api(&mut self, invoke: Invoke<R>) -> bool { self.0.extend_api(invoke) }
}
