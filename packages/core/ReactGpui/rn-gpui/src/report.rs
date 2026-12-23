//! What an app leaves behind when something goes wrong: a log file, the reason
//! for a panic, and a message to the person in front of it.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

/// How large the log grows before it becomes the previous one.
const LOG_LIMIT: u64 = 2 * 1024 * 1024;

/// The file warnings and errors are written to: the one `RN_GPUI_LOG_FILE`
/// names, else one in the app's data folder for a release build, whose stderr
/// nobody sees.
fn log_path(app_id: &str) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("RN_GPUI_LOG_FILE").filter(|path| !path.is_empty()) {
        return Some(PathBuf::from(path));
    }
    (!cfg!(debug_assertions)).then(|| {
        crate::desktop::app_dir::app_dir()
            .join("logs")
            .join(format!("{}.log", crate::desktop::app_dir::safe_id(app_id)))
    })
}

struct LogFile {
    path: PathBuf,
    file: std::fs::File,
    size: u64,
}

impl LogFile {
    fn open(path: &Path) -> std::io::Result<Self> {
        if let Some(folder) = path.parent() {
            std::fs::create_dir_all(folder)?;
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)?;
        Ok(Self {
            path: path.to_owned(),
            size: file.metadata()?.len(),
            file,
        })
    }

    /// Keeps the full log as `<name>.previous.log` and starts a new one.
    fn rotate(&mut self) -> std::io::Result<()> {
        std::fs::rename(&self.path, self.path.with_extension("previous.log"))?;
        *self = Self::open(&self.path)?;
        Ok(())
    }
}

impl Write for LogFile {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        // Without a new file, the full one goes on.
        if self.size >= LOG_LIMIT && self.rotate().is_err() {
            self.size = 0;
        }
        let written = self.file.write(bytes)?;
        self.size += written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}

/// Writes each record where the process logger does, and warnings and errors to
/// the log file as well.
struct FileLogger {
    process: Box<dyn log::Log>,
    file: env_logger::Logger,
}

impl log::Log for FileLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        self.file.enabled(metadata) || self.process.enabled(metadata)
    }

    fn log(&self, record: &log::Record<'_>) {
        self.file.log(record);
        self.process.log(record);
    }

    fn flush(&self) {
        self.file.flush();
        self.process.flush();
    }
}

/// Adds the log file to `process`, when there is one, and records panics in it.
pub fn with_log_file(process: Box<dyn log::Log>, app_id: &str) -> Box<dyn log::Log> {
    let Some(file) = log_path(app_id).and_then(|path| {
        LogFile::open(&path)
            .map_err(|error| eprintln!("no log file at {}: {error}", path.display()))
            .ok()
    }) else {
        return process;
    };
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        log::error!("{panic}\n{}", std::backtrace::Backtrace::force_capture());
        previous(panic);
    }));
    Box::new(FileLogger {
        process,
        file: env_logger::Builder::new()
            .filter_level(log::LevelFilter::Warn)
            .format_timestamp_millis()
            .target(env_logger::Target::Pipe(Box::new(file)))
            .write_style(env_logger::WriteStyle::Never)
            .build(),
    })
}

/// Ends an app that cannot start, after telling the person why.
pub fn startup_failed(reason: &str) -> ! {
    log::error!("the app could not start: {reason}");
    if !cfg!(feature = "test-driver") && std::env::var_os("RN_GPUI_SMOKE").is_none() {
        system_message("The app could not start", reason);
    }
    crate::bootstrap::exit_now(1)
}

#[cfg(target_os = "windows")]
fn system_message(title: &str, text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let wide = |text: &str| -> Vec<u16> { text.encode_utf16().chain(Some(0)).collect() };
    // SAFETY: both strings are NUL-terminated and outlive the call.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            wide(text).as_ptr(),
            wide(title).as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(target_os = "macos")]
fn system_message(title: &str, text: &str) {
    let _ = std::process::Command::new("/usr/bin/osascript")
        .args([
            "-e",
            "on run {heading, reason}",
            "-e",
            "display alert heading message reason as critical",
            "-e",
            "end run",
            title,
            text,
        ])
        .status();
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn system_message(title: &str, text: &str) {
    let title = format!("--title={title}");
    let shown = std::process::Command::new("zenity")
        .args(["--error", "--no-markup", &title, &format!("--text={text}")])
        .status();
    if shown.is_err() {
        let _ = std::process::Command::new("kdialog")
            .args([&title, "--error", text])
            .status();
    }
}

/// Offers to start the app again after an error React Native calls fatal: the
/// tree that threw it is gone, and what is left can be an empty window.
pub fn js_failed(cx: &mut gpui::App) {
    static ASKED: AtomicBool = AtomicBool::new(false);
    if ASKED.swap(true, Ordering::Relaxed) {
        return;
    }
    let request = crate::builtins::alert::Request {
        title: "Something went wrong".into(),
        message: Some("The app ran into an error and may not work until it is restarted.".into()),
        buttons: vec![
            ("0".into(), "Continue".into()),
            ("1".into(), "Restart".into()),
        ],
        cancel: Some(0),
        destructive: None,
        preferred: Some(1),
        cancelable: true,
        input: crate::builtins::alert::Input::None,
        default_value: String::new(),
        dark: None,
    };
    let app = cx.to_async();
    crate::builtins::alert::dialog::present(
        cx,
        request,
        Box::new(move |outcome| {
            ASKED.store(false, Ordering::Relaxed);
            if matches!(
                outcome,
                crate::builtins::alert::Outcome::Button { position: 1, .. }
            ) {
                match crate::builtins::app::start_again() {
                    Ok(()) => app.update(|cx| cx.quit()),
                    Err(error) => log::error!("{error}"),
                }
            }
        }),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_log_becomes_the_previous_one() {
        let path = std::env::temp_dir().join(format!("rn-gpui-log-{}.log", std::process::id()));
        let previous = path.with_extension("previous.log");
        std::fs::write(&path, vec![b'a'; LOG_LIMIT as usize]).unwrap();
        let mut log = LogFile::open(&path).unwrap();
        log.write_all(b"next").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"next");
        assert_eq!(std::fs::metadata(&previous).unwrap().len(), LOG_LIMIT);
        drop(log);
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(previous);
    }
}
