//! `App`: the running application as a whole: its launch arguments, quitting
//! and relaunching.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rn_gpui_module::{ModuleError, ModuleThread};

use crate::builtins::main_thread::on_main;
use crate::builtins::rn_gpui_specs::{NativeGpuiAppEvents, NativeGpuiAppSpec};

struct AppModule;

/// How many JavaScript listeners `quitRequested` has.
static QUIT_LISTENERS: AtomicUsize = AtomicUsize::new(0);
static QUIT_ASKED_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// The user asked to quit, from the menu or the tray. An app that listens is
/// asked first. Asking again within three seconds quits, so an app that hangs
/// can still be left.
pub(crate) fn request_quit(cx: &mut gpui::App) {
    if QUIT_LISTENERS.load(Ordering::Relaxed) == 0 {
        cx.quit();
        return;
    }
    let previous = QUIT_ASKED_AT
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .replace(Instant::now());
    if previous.is_some_and(|asked| asked.elapsed() < Duration::from_secs(3)) {
        log::warn!("[desktop] quit was asked for twice; quitting");
        cx.quit();
        return;
    }
    crate::desktop::windows::emit_window_event(
        cx,
        "gpuiDesktop:quitRequested",
        serde_json::json!({}),
    );
}

#[cfg(target_os = "macos")]
fn beep() {
    #[link(name = "AppKit", kind = "framework")]
    // SAFETY: `NSBeep` takes no arguments and may be called from any thread.
    unsafe extern "C" {
        fn NSBeep();
    }
    // SAFETY: see the declaration.
    unsafe { NSBeep() }
}

#[cfg(target_os = "windows")]
fn beep() {
    #[link(name = "user32")]
    // SAFETY: `MessageBeep` takes a sound type and may be called from any thread.
    unsafe extern "system" {
        fn MessageBeep(kind: u32) -> i32;
    }
    // SAFETY: see the declaration; `u32::MAX` is the default beep.
    unsafe {
        MessageBeep(u32::MAX);
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn beep() {
    use std::io::Write;
    let _ = std::io::stderr().write_all(b"\x07");
}

/// Starts another copy of the app with the same arguments, which takes over once
/// this one ends.
pub(crate) fn start_again() -> Result<(), String> {
    let executable =
        std::env::current_exe().map_err(|error| format!("the executable is unknown: {error}"))?;
    std::process::Command::new(executable)
        .args(std::env::args().skip(1))
        .env(
            crate::desktop::deep_link::RELAUNCHED_FROM,
            std::process::id().to_string(),
        )
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("the app could not be started: {error}"))
}

impl NativeGpuiAppSpec for AppModule {
    const THREAD: ModuleThread = ModuleThread::Main;

    fn new(_events: NativeGpuiAppEvents) -> Self {
        // The listeners of the runtime before a reload are gone.
        QUIT_LISTENERS.store(0, Ordering::Relaxed);
        Self
    }

    fn launch_args(&self) -> Result<Vec<String>, ModuleError> {
        Ok(std::env::args().skip(1).collect())
    }

    async fn quit(&self) -> Result<(), ModuleError> {
        on_main(|cx| cx.quit()).await
    }

    async fn exit(&self, code: f64) -> Result<(), ModuleError> {
        crate::bootstrap::exit_now(code as i32)
    }

    async fn relaunch(&self) -> Result<(), ModuleError> {
        start_again().map_err(ModuleError::new)?;
        on_main(|cx| cx.quit()).await
    }

    async fn beep(&self) -> Result<(), ModuleError> {
        on_main(|_| beep()).await
    }

    fn add_listener(&self, _event_name: String) {
        QUIT_LISTENERS.fetch_add(1, Ordering::Relaxed);
    }

    fn remove_listeners(&self, count: f64) {
        let _ = QUIT_LISTENERS.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |listeners| {
            Some(listeners.saturating_sub(count as usize))
        });
    }
}

pub fn register() {
    rn_gpui_module::register(crate::builtins::rn_gpui_specs::native_gpui_app_module::<
        AppModule,
    >());
}
