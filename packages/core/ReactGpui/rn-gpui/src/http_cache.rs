//! The files GPUI loads over HTTP (images, vector images, fonts), kept on disk
//! for as long as their servers allow.
//!
//! One file per URL: a line of JSON, then the body. A file that cannot be read
//! or written is a miss.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const LIMIT: u64 = 256 << 20;
const LARGEST: usize = 32 << 20;

static DIRECTORY: OnceLock<PathBuf> = OnceLock::new();
/// What the files take, once they have been counted.
static STORED: AtomicU64 = AtomicU64::new(0);

pub(crate) type Headers = [(String, String)];

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Entry {
    etag: String,
    last_modified: String,
    /// In seconds since the epoch.
    expires: u64,
    /// Whether it may be shown when its server does not answer.
    pub(crate) offline: bool,
    pub(crate) body: Vec<u8>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

fn header<'a>(headers: &'a Headers, name: &str) -> &'a str {
    headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map_or("", |(_, value)| value.as_str())
}

impl Entry {
    /// What a response allows to keep, without its body.
    fn allowed_by(headers: &Headers, now: u64) -> Option<Self> {
        let control = header(headers, "cache-control").to_ascii_lowercase();
        let directives: Vec<&str> = control.split(',').map(str::trim).collect();
        let varies = header(headers, "vary")
            .split(',')
            .map(str::trim)
            .any(|name| !name.is_empty() && !name.eq_ignore_ascii_case("accept-encoding"));
        if directives.contains(&"no-store") || varies {
            return None;
        }
        let no_cache = directives.contains(&"no-cache");
        let age: u64 = header(headers, "age").parse().unwrap_or(0);
        let lifetime = directives
            .iter()
            .find_map(|directive| directive.strip_prefix("max-age="))
            .and_then(|seconds| seconds.parse::<u64>().ok())
            .filter(|_| !no_cache)
            .map_or(0, |seconds| seconds.saturating_sub(age));
        let entry = Self {
            etag: header(headers, "etag").to_owned(),
            last_modified: header(headers, "last-modified").to_owned(),
            expires: now.saturating_add(lifetime),
            offline: !no_cache && !directives.contains(&"must-revalidate"),
            body: Vec::new(),
        };
        (lifetime > 0 || !entry.etag.is_empty() || !entry.last_modified.is_empty()).then_some(entry)
    }

    pub(crate) fn is_fresh(&self) -> bool {
        now() < self.expires
    }

    /// The headers that ask the server whether the file changed.
    pub(crate) fn conditions(&self) -> Vec<String> {
        let mut conditions = Vec::new();
        if !self.etag.is_empty() {
            conditions.push(format!("If-None-Match: {}", self.etag));
        }
        if !self.last_modified.is_empty() {
            conditions.push(format!("If-Modified-Since: {}", self.last_modified));
        }
        conditions
    }
}

fn file_in(directory: &Path, url: &str) -> PathBuf {
    // FNV-1a. Two URLs with one hash replace each other: the URL is in the file.
    let hash = url.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    directory.join(format!("{hash:016x}"))
}

fn read(directory: &Path, url: &str) -> Option<Entry> {
    let bytes = std::fs::read(file_in(directory, url)).ok()?;
    let line = bytes.iter().position(|byte| *byte == b'\n')?;
    let about: serde_json::Value = serde_json::from_slice(&bytes[..line]).ok()?;
    let text = |key: &str| about[key].as_str().unwrap_or_default().to_owned();
    let body = &bytes[line + 1..];
    if about["url"] != url || about["length"] != body.len() {
        return None;
    }
    Some(Entry {
        etag: text("etag"),
        last_modified: text("lastModified"),
        expires: about["expires"].as_u64()?,
        offline: about["offline"].as_bool()?,
        body: body.to_vec(),
    })
}

fn write(directory: &Path, url: &str, entry: &Entry) -> std::io::Result<u64> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut bytes = serde_json::json!({
        "url": url,
        "etag": entry.etag,
        "lastModified": entry.last_modified,
        "expires": entry.expires,
        "offline": entry.offline,
        "length": entry.body.len(),
    })
    .to_string()
    .into_bytes();
    bytes.push(b'\n');
    bytes.extend_from_slice(&entry.body);
    std::fs::create_dir_all(directory)?;
    // Renamed into place, so a reader never sees half a file.
    let partial = directory.join(format!(
        "{}-{}.part",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let written = std::fs::write(&partial, &bytes)
        .and_then(|()| std::fs::rename(&partial, file_in(directory, url)));
    if written.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    written.map(|()| bytes.len() as u64)
}

/// Deletes the files written longest ago until the rest fit in `limit`, and
/// returns what those take.
fn prune(directory: &Path, limit: u64) -> u64 {
    let Ok(files) = std::fs::read_dir(directory) else {
        return 0;
    };
    let mut files: Vec<_> = files
        .flatten()
        .filter_map(|file| {
            let about = file.metadata().ok().filter(std::fs::Metadata::is_file)?;
            Some((about.modified().ok()?, about.len(), file.path()))
        })
        .collect();
    files.sort();
    let mut total: u64 = files.iter().map(|(_, size, _)| size).sum();
    for (_, size, path) in files {
        if total <= limit {
            break;
        }
        if std::fs::remove_file(path).is_ok() {
            total -= size;
        }
    }
    total
}

/// `<per-user cache dir>/rn-gpui/<app>`.
fn directory_for(app_id: &str) -> Option<PathBuf> {
    let home = || std::env::var_os("HOME").map(PathBuf::from);
    let base = if let Some(directory) = crate::desktop::app_dir::data_dir_override() {
        directory.join("cache")
    } else if cfg!(target_os = "windows") {
        PathBuf::from(std::env::var_os("LOCALAPPDATA")?)
    } else if cfg!(target_os = "macos") {
        home()?.join("Library/Caches")
    } else {
        std::env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .or_else(|| Some(home()?.join(".cache")))?
    };
    let app = crate::desktop::app_dir::safe_id(app_id);
    Some(base.join("rn-gpui").join(app).join("http"))
}

pub(crate) fn install(app_id: &str) {
    let Some(directory) = directory_for(app_id) else {
        return;
    };
    let _ = DIRECTORY.set(directory.clone());
    std::thread::spawn(move || STORED.fetch_add(prune(&directory, LIMIT), Ordering::Relaxed));
}

pub(crate) fn get(url: &str) -> Option<Entry> {
    read(DIRECTORY.get()?, url)
}

/// Keeps `body`, or drops what was kept, as the headers of its response say.
pub(crate) fn put(url: &str, headers: &Headers, body: &[u8]) {
    let Some(directory) = DIRECTORY.get() else {
        return;
    };
    let entry = Entry::allowed_by(headers, now()).filter(|_| body.len() <= LARGEST);
    let Some(mut entry) = entry else {
        let _ = std::fs::remove_file(file_in(directory, url));
        return;
    };
    entry.body = body.to_vec();
    match write(directory, url, &entry) {
        Ok(size) if STORED.fetch_add(size, Ordering::Relaxed) + size > LIMIT => {
            // Below the limit, so the next files do not each start this again.
            STORED.store(prune(directory, LIMIT / 4 * 3), Ordering::Relaxed);
        }
        Ok(_) => {}
        Err(error) => log::debug!("could not cache {url}: {error}"),
    }
}

/// The server said that `entry` is still current.
pub(crate) fn renew(url: &str, headers: &Headers, entry: &Entry) {
    // A 304 repeats only some of the headers.
    let mut headers = headers.to_vec();
    for (name, value) in [
        ("etag", &entry.etag),
        ("last-modified", &entry.last_modified),
    ] {
        if header(&headers, name).is_empty() {
            headers.push((name.to_owned(), value.clone()));
        }
    }
    put(url, &headers, &entry.body);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(headers: &[(&str, &str)]) -> Option<Entry> {
        let headers: Vec<_> = headers
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        Entry::allowed_by(&headers, 1000)
    }

    #[test]
    fn a_response_says_whether_and_how_long_it_is_kept() {
        assert_eq!(allowed(&[]), None);
        assert_eq!(
            allowed(&[("Cache-Control", "no-store"), ("ETag", "a")]),
            None
        );
        assert_eq!(
            allowed(&[("Cache-Control", "max-age=60"), ("Vary", "Cookie")]),
            None
        );
        let entry = allowed(&[("cache-control", "public, max-age=60"), ("Age", "20")]).unwrap();
        assert_eq!((entry.expires, entry.offline), (1040, true));
        let entry = allowed(&[("Cache-Control", "no-cache, max-age=60"), ("ETag", "a")]).unwrap();
        assert_eq!((entry.expires, entry.offline), (1000, false));
        assert_eq!(entry.conditions(), ["If-None-Match: a"]);
    }

    #[test]
    fn files_come_back_whole_and_the_oldest_go_first() {
        let directory =
            std::env::temp_dir().join(format!("rn-gpui-http-cache-{}", std::process::id()));
        let entry = |byte: u8| Entry {
            etag: "\"x\"".into(),
            body: vec![byte; 1000],
            ..Entry::default()
        };
        for (at, url) in ["a", "b", "c"].iter().enumerate() {
            write(&directory, url, &entry(at as u8)).unwrap();
            let file = std::fs::File::options()
                .write(true)
                .open(file_in(&directory, url))
                .unwrap();
            file.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(at as u64 + 1))
                .unwrap();
        }
        assert_eq!(read(&directory, "b"), Some(entry(1)));
        prune(&directory, 2500);
        assert_eq!(read(&directory, "a"), None);
        assert_eq!(read(&directory, "c"), Some(entry(2)));
        std::fs::write(file_in(&directory, "c"), b"{}\nhalf").unwrap();
        assert_eq!(read(&directory, "c"), None);
        std::fs::remove_dir_all(&directory).unwrap();
    }
}
