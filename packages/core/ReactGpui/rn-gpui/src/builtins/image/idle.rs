//! Images no mounted view shows any more. The latest ones stay decoded, so going
//! back to a screen shows them at once, and older ones are released.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Duration;

use gpui::{App, ImageSource, ImgResourceLoader, RenderImage};

/// How many bytes of decoded pixels stay without a view.
const IDLE_LIMIT: usize = 64 * 1024 * 1024;
/// GPUI decodes larger pictures again for the size they are drawn at.
const LARGEST_KEPT: usize = 4 * 1024 * 1024;

#[derive(Default)]
struct Images {
    shown_by: HashMap<i32, String>,
    views: HashMap<String, usize>,
    /// Drawn at least once, so GPUI has an entry for them.
    drawn: HashSet<String>,
    /// Longest without a view first.
    idle: VecDeque<String>,
    trim_scheduled: bool,
}

thread_local! {
    static IMAGES: RefCell<Images> = RefCell::default();
}

impl Images {
    fn show(&mut self, tag: i32, uri: Option<&str>) {
        if self.shown_by.get(&tag).map(String::as_str) == uri {
            return;
        }
        if let Some(previous) = self.shown_by.remove(&tag) {
            let views = self.views.entry(previous.clone()).or_default();
            *views = views.saturating_sub(1);
            if *views == 0 {
                self.views.remove(&previous);
                self.idle.push_back(previous);
            }
        }
        if let Some(uri) = uri {
            let views = self.views.entry(uri.to_owned()).or_default();
            *views += 1;
            if *views == 1 {
                self.idle.retain(|idle| idle != uri);
            }
            self.shown_by.insert(tag, uri.to_owned());
        }
    }
}

/// Notes the image a mounted view shows; `None` once it shows none.
pub(crate) fn show(tag: i32, uri: Option<&str>) {
    IMAGES.with_borrow_mut(|images| images.show(tag, uri));
}

pub(crate) fn note_drawn(uri: &str) {
    IMAGES.with_borrow_mut(|images| {
        if !images.drawn.contains(uri) {
            images.drawn.insert(uri.to_owned());
        }
    });
}

/// Releases images over the limit, once the frame that drops them is on screen.
pub(crate) fn schedule_trim(cx: &mut App) {
    let wanted = IMAGES.with_borrow_mut(|images| {
        !images.idle.is_empty() && !std::mem::replace(&mut images.trim_scheduled, true)
    });
    if !wanted {
        return;
    }
    let settled = cx.background_executor().timer(Duration::from_secs(1));
    cx.spawn(async move |cx| {
        settled.await;
        cx.update(|cx| {
            IMAGES.with_borrow_mut(|images| images.trim_scheduled = false);
            trim(IDLE_LIMIT, cx);
        });
    })
    .detach();
}

/// Releases idle images, oldest first, until at most `limit` bytes are left, and
/// the ones that failed to load, which are tried again when next shown.
pub(crate) fn trim(limit: usize, cx: &mut App) {
    let (idle, drawn) = IMAGES.with_borrow_mut(|images| {
        let idle = std::mem::take(&mut images.idle);
        let drawn: HashSet<String> = idle
            .iter()
            .filter(|uri| images.drawn.contains(*uri))
            .cloned()
            .collect();
        (idle, drawn)
    });
    let mut kept = VecDeque::new();
    let mut total = 0;
    for uri in idle.into_iter().rev() {
        if !drawn.contains(&uri) {
            continue;
        }
        let bytes = match loaded(&uri, cx) {
            Loaded::Pixels(bytes) => bytes,
            Loaded::Pending => 0,
            Loaded::Failed => usize::MAX,
        };
        if bytes <= limit.saturating_sub(total) {
            total += bytes;
            kept.push_front(uri);
        } else {
            release(&uri, cx);
        }
    }
    IMAGES.with_borrow_mut(|images| {
        kept.append(&mut images.idle);
        images.idle = kept;
    });
}

enum Loaded {
    Pixels(usize),
    Pending,
    Failed,
}

fn byte_size(image: &RenderImage) -> usize {
    let size = image.size(0);
    let pixels = size.width.0.max(0) as usize * size.height.0.max(0) as usize;
    (pixels * 4).min(LARGEST_KEPT) * image.frame_count().max(1)
}

fn loaded(uri: &str, cx: &mut App) -> Loaded {
    let (processed, failed) = super::processed::held(uri);
    if failed {
        return Loaded::Failed;
    }
    if processed > 0 {
        return Loaded::Pixels(processed);
    }
    match super::source(uri) {
        None => Loaded::Pending,
        Some(ImageSource::Resource(resource)) => {
            match cx.fetch_asset::<ImgResourceLoader>(&resource) {
                Some(Ok(image)) => Loaded::Pixels(byte_size(&image)),
                Some(Err(_)) => Loaded::Failed,
                None => Loaded::Pending,
            }
        }
        // The pixels of a `data:` image are out of reach here; most are small.
        _ => Loaded::Pixels(uri.len() * 4),
    }
}

fn release(uri: &str, cx: &mut App) {
    IMAGES.with_borrow_mut(|images| images.drawn.remove(uri));
    super::processed::forget(uri, cx);
    let Some(source) = super::source(uri) else {
        return;
    };
    if let ImageSource::Resource(resource) = &source {
        if let Some(Ok(image)) = cx.fetch_asset::<ImgResourceLoader>(resource) {
            cx.drop_image(image, None);
        }
    }
    source.remove_asset(cx);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_image_is_idle_once_its_last_view_is_gone() {
        let mut images = Images::default();
        images.show(1, Some("a"));
        images.show(2, Some("a"));
        images.show(1, None);
        assert!(images.idle.is_empty());
        images.show(2, Some("b"));
        assert_eq!(images.idle, ["a"]);
        images.show(3, Some("a"));
        assert!(images.idle.is_empty());
    }
}
