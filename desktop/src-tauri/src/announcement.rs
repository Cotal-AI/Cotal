//! What the window says to a screen reader on Linux. WebKitGTK sends no accessibility event when a live region of the page
//! changes, so the page passes the text here (`src/linux-announcements.ts`) and the window sends it as a notification.

/// Say `text` once, without interrupting, while the window is open. Does nothing on macOS and Windows, where the page's own
/// live regions are spoken.
#[tauri::command]
pub fn say_to_screen_reader(window: tauri::WebviewWindow, text: String) {
    #[cfg(target_os = "linux")]
    {
        use gtk::{glib::subclass::SignalId, prelude::*};
        /// `ATK_LIVE_POLITE`.
        const POLITE: i32 = 1;
        // A window closed to the tray keeps running its page.
        if !window.is_visible().unwrap_or(false) { return; }
        let Some(accessible) = window.gtk_window().ok().and_then(|window| window.accessible()) else { return };
        // ATK has this signal since 2.50. Sending one it doesn't know would end the app.
        if SignalId::lookup("notification", accessible.type_()).is_none() { return; }
        accessible.emit_by_name::<()>("notification", &[&text, &POLITE]);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (window, text);
}
