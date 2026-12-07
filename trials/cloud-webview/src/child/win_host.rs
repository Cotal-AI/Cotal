use super::{SPLIT, TrialResult, Window};
use std::num::NonZeroIsize;
use windows::{core::w, Win32::{Foundation::HWND, UI::WindowsAndMessaging::*}};
use wry::raw_window_handle::{HandleError, HasWindowHandle, RawWindowHandle, Win32WindowHandle, WindowHandle};

pub(super) struct Host(HWND);

impl Host {
    pub(super) fn new(window: &Window) -> TrialResult<Self> {
        let RawWindowHandle::Win32(parent) = window.window_handle()?.as_raw() else {
            return Err("main window is not Win32".into());
        };
        let hwnd = unsafe {
            CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), w!(""),
                WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
                0, 0, 1, 1, Some(HWND(parent.hwnd.get() as _)), None, None, None)?
        };
        Ok(Self(hwnd))
    }

    pub(super) fn resize(&self, window: &Window) -> TrialResult {
        let size = window.inner_size()?;
        let left = (SPLIT * window.scale_factor()?).round() as i32;
        unsafe { MoveWindow(self.0, left, 0, (size.width as i32 - left).max(1), size.height as i32, true)?; }
        Ok(())
    }
}

impl HasWindowHandle for Host {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let hwnd = NonZeroIsize::new(self.0.0 as isize).ok_or(HandleError::Unavailable)?;
        Ok(unsafe { WindowHandle::borrow_raw(Win32WindowHandle::new(hwnd).into()) })
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        let _ = unsafe { DestroyWindow(self.0) };
    }
}
