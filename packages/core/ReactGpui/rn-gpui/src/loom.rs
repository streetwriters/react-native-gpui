//! What the Loom renderer hears from the views: the interaction states its styles
//! key on, and the scroll, pan, gesture and pointer positions its native sources
//! follow. In a Fabric build every function returns at once.

use crate::events::{Phase, Target};
use gpui::{point, px, App, PinchEvent, Pixels, Point, TouchPhase};
use std::cell::RefCell;
use std::collections::VecDeque;

/// `LoomStateKind`.
const HOVERED: u32 = 0;
const FOCUSED: u32 = 2;
const PRESSED: u32 = 3;
const PLACEHOLDER_SHOWN: u32 = 6;

/// `LoomSources::Kind`.
const PAN: u32 = 2;
const GESTURE: u32 = 3;
const POINTER: u32 = 4;

/// How far a press may leave its view and still hold, as `Pressable` has it.
const PRESS_RETENTION: f32 = 20.0;
/// How far the pointer moves before a press is a pan.
const PAN_SLOP: f32 = 4.0;
/// The movement a pan's velocity is taken from.
const VELOCITY_WINDOW_MS: f64 = 100.0;

#[cfg(not(test))]
use rn_gpui_sys::ffi;

/// The unit tests link no C++.
#[cfg(test)]
mod ffi {
    pub fn rn_gpui_loom_any_source(_: u32) -> bool {
        false
    }
    pub fn rn_gpui_loom_has_source(_: i32, _: u32) -> bool {
        false
    }
    pub fn rn_gpui_loom_state(_: i32, _: u32, _: bool) {}
    pub fn rn_gpui_loom_scrolled(_: i32, _: f32, _: f32) {}
    pub fn rn_gpui_loom_panned(_: i32, _: f32, _: f32, _: bool, _: f32, _: f32) {}
    pub fn rn_gpui_loom_gestured(_: i32, _: f32, _: f32, _: f32, _: bool, _: i32) {}
    pub fn rn_gpui_loom_pointed(_: i32, _: f32, _: f32, _: bool) {}
}

#[derive(Default)]
struct Pan {
    tag: i32,
    start: Point<Pixels>,
    moving: bool,
    samples: Samples,
}

#[derive(Default)]
struct State {
    focused: Option<i32>,
    /// The view a press is held on, until it moves off it.
    pressed: Option<i32>,
    pan: Option<Pan>,
    /// The view whose gesture source follows the press.
    gesture: Option<i32>,
    /// The view a pinch goes to, and its scale so far.
    pinch: Option<(i32, f32)>,
    /// The views with a pointer source the pointer is over.
    pointed: Vec<i32>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

/// Where the pointer was lately, for its velocity.
#[derive(Default)]
struct Samples(VecDeque<(f64, Point<Pixels>)>);

impl Samples {
    fn push(&mut self, now: f64, position: Point<Pixels>) {
        self.0.push_back((now, position));
        while self
            .0
            .front()
            .is_some_and(|(at, _)| now - at > VELOCITY_WINDOW_MS)
        {
            self.0.pop_front();
        }
    }

    /// Points a second.
    fn velocity(&self) -> (f32, f32) {
        let (Some((from, first)), Some((to, last))) = (self.0.front(), self.0.back()) else {
            return (0.0, 0.0);
        };
        let seconds = ((to - from) / 1000.0) as f32;
        if seconds <= 0.0 {
            return (0.0, 0.0);
        }
        (
            f32::from(last.x - first.x) / seconds,
            f32::from(last.y - first.y) / seconds,
        )
    }
}

/// Starts the renderer's settings and its snapshot store, before the script
/// loads.
#[cfg(not(test))]
pub(crate) fn configure(app_id: &str, bundle: &str) {
    if !rn_gpui_sys::LOOM {
        return;
    }
    let settings = match std::env::var("RN_GPUI_LOOM_SETTINGS") {
        Ok(more) => format!("{},{more}", rn_gpui_sys::LOOM_SETTINGS),
        Err(_) => rn_gpui_sys::LOOM_SETTINGS.to_owned(),
    };
    // A snapshot belongs to the bundle that drew it.
    let stamp = std::fs::metadata(bundle)
        .ok()
        .map(|file| {
            let modified = file
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |since| since.as_millis());
            format!("{}-{modified}", file.len())
        })
        .unwrap_or_default();
    let directory = crate::desktop::app_dir::app_dir()
        .join("loom-snapshots")
        .join(crate::desktop::app_dir::safe_id(app_id));
    ffi::rn_gpui_loom_configure(
        &settings,
        &directory.to_string_lossy(),
        app_id,
        &stamp,
        &crate::builtins::i18n::locale(),
    );
}

#[cfg(test)]
pub(crate) fn configure(_app_id: &str, _bundle: &str) {}

/// The pointer is now over `tag` and its ancestors, or over nothing.
pub(crate) fn hovered(tag: Option<i32>) {
    if rn_gpui_sys::LOOM {
        ffi::rn_gpui_loom_state(tag.unwrap_or(0), HOVERED, tag.is_some());
    }
}

/// `tag` took or lost the focus. The view that takes it may report first.
pub(crate) fn focused(tag: i32, on: bool) {
    if !rn_gpui_sys::LOOM {
        return;
    }
    let report = STATE.with_borrow_mut(|state| {
        if on {
            state.focused = Some(tag);
            return true;
        }
        let held = state.focused == Some(tag);
        if held {
            state.focused = None;
        }
        held
    });
    if report {
        ffi::rn_gpui_loom_state(tag, FOCUSED, on);
    }
}

/// A text input became empty or stopped being empty.
pub(crate) fn placeholder_shown(tag: i32, shown: bool) {
    if rn_gpui_sys::LOOM {
        ffi::rn_gpui_loom_state(tag, PLACEHOLDER_SHOWN, shown);
    }
}

/// A scroll view's content moved.
pub(crate) fn scrolled(tag: i32, offset: Point<f32>) {
    if rn_gpui_sys::LOOM {
        ffi::rn_gpui_loom_scrolled(tag, offset.x, offset.y);
    }
}

/// The innermost view of `chain` that produces a source of `kind`.
fn producer(chain: &[i32], kind: u32) -> Option<i32> {
    if !ffi::rn_gpui_loom_any_source(kind) {
        return None;
    }
    chain
        .iter()
        .copied()
        .find(|tag| ffi::rn_gpui_loom_has_source(*tag, kind))
}

/// A left press began, moved or ended at `page`, a point of the surface.
pub(crate) fn press(target: &Target, page: Point<Pixels>, phase: Phase, cx: &App) {
    if !rn_gpui_sys::LOOM {
        return;
    }
    STATE.with_borrow_mut(|state| {
        press_state(state, target, page, phase, cx);
        press_pan(state, target, page, phase);
        press_gesture(state, target, page, phase, cx);
    });
}

fn press_state(state: &mut State, target: &Target, page: Point<Pixels>, phase: Phase, cx: &App) {
    match phase {
        Phase::Start => {
            state.pressed = Some(target.tag);
            ffi::rn_gpui_loom_state(target.tag, PRESSED, true);
        }
        Phase::Move => {
            let Some(tag) = state.pressed else {
                return;
            };
            let inside = crate::events::local_in(cx, target.node_tag, page).is_none_or(
                |(local, (width, height))| {
                    let (x, y) = (f32::from(local.x), f32::from(local.y));
                    (-PRESS_RETENTION..=width + PRESS_RETENTION).contains(&x)
                        && (-PRESS_RETENTION..=height + PRESS_RETENTION).contains(&y)
                },
            );
            if !inside {
                state.pressed = None;
                ffi::rn_gpui_loom_state(tag, PRESSED, false);
            }
        }
        Phase::End | Phase::Cancel => {
            if let Some(tag) = state.pressed.take() {
                ffi::rn_gpui_loom_state(tag, PRESSED, false);
            }
        }
    }
}

fn press_pan(state: &mut State, target: &Target, page: Point<Pixels>, phase: Phase) {
    let now = crate::events::now_ms();
    if matches!(phase, Phase::Start) {
        state.pan = producer(&target.chain, PAN).map(|tag| Pan {
            tag,
            start: page,
            ..Default::default()
        });
    }
    let Some(pan) = state.pan.as_mut() else {
        return;
    };
    pan.samples.push(now, page);
    let (x, y) = (
        f32::from(page.x - pan.start.x),
        f32::from(page.y - pan.start.y),
    );
    let ended = matches!(phase, Phase::End | Phase::Cancel);
    if !pan.moving && !ended {
        pan.moving = x.hypot(y) >= PAN_SLOP;
    }
    if pan.moving {
        let (velocity_x, velocity_y) = pan.samples.velocity();
        ffi::rn_gpui_loom_panned(pan.tag, x, y, !ended, velocity_x, velocity_y);
    }
    if ended {
        state.pan = None;
    }
}

fn press_gesture(state: &mut State, target: &Target, page: Point<Pixels>, phase: Phase, cx: &App) {
    if matches!(phase, Phase::Start) {
        state.gesture = producer(&target.chain, GESTURE);
    }
    let Some(tag) = state.gesture else {
        return;
    };
    let held = !matches!(phase, Phase::End | Phase::Cancel);
    if let Some((focal, _)) = crate::events::local_in(cx, tag, page) {
        ffi::rn_gpui_loom_gestured(
            tag,
            1.0,
            f32::from(focal.x),
            f32::from(focal.y),
            held,
            i32::from(held),
        );
    }
    if !held {
        state.gesture = None;
    }
}

/// The pointer moved over `target`, or left every view.
pub(crate) fn pointed(target: Option<&Target>, page: Point<Pixels>, cx: &App) {
    if !rn_gpui_sys::LOOM {
        return;
    }
    let over: Vec<i32> = match target {
        Some(target) if ffi::rn_gpui_loom_any_source(POINTER) => target
            .chain
            .iter()
            .copied()
            .filter(|tag| ffi::rn_gpui_loom_has_source(*tag, POINTER))
            .collect(),
        _ => Vec::new(),
    };
    let left = STATE.with_borrow_mut(|state| std::mem::replace(&mut state.pointed, over.clone()));
    let report = |tag: i32, inside: bool| {
        let local = crate::events::local_in(cx, tag, page)
            .map_or(point(px(0.0), px(0.0)), |(local, _)| local);
        ffi::rn_gpui_loom_pointed(tag, f32::from(local.x), f32::from(local.y), inside);
    };
    for tag in left.into_iter().filter(|tag| !over.contains(tag)) {
        report(tag, false);
    }
    for tag in over {
        report(tag, true);
    }
}

/// A trackpad pinch, which is a gesture of two fingers at the pointer.
pub(crate) fn pinched(event: &PinchEvent, cx: &App) {
    if !rn_gpui_sys::LOOM || !ffi::rn_gpui_loom_any_source(GESTURE) {
        return;
    }
    let Some(target) = crate::wheel::target_at(cx, event.position) else {
        return;
    };
    STATE.with_borrow_mut(|state| {
        if matches!(event.phase, TouchPhase::Started) {
            state.pinch = producer(&target.chain, GESTURE).map(|tag| (tag, 1.0));
        }
        let Some((tag, scale)) = state.pinch.as_mut() else {
            return;
        };
        *scale = (*scale * (1.0 + event.delta)).max(0.0);
        let held = !matches!(event.phase, TouchPhase::Ended | TouchPhase::Cancelled);
        if let Some((focal, _)) = crate::events::local_in(cx, *tag, target.page(event.position)) {
            ffi::rn_gpui_loom_gestured(
                *tag,
                if held { *scale } else { 1.0 },
                f32::from(focal.x),
                f32::from(focal.y),
                held,
                if held { 2 } else { 0 },
            );
        }
        if !held {
            state.pinch = None;
        }
    });
}

/// Forgets what is held, for when the views are gone.
pub(crate) fn clear() {
    STATE.take();
}

#[cfg(test)]
mod tests {
    use super::Samples;
    use gpui::{point, px};

    #[test]
    fn velocity_covers_the_last_moments_only() {
        let mut samples = Samples::default();
        samples.push(0.0, point(px(0.0), px(0.0)));
        samples.push(500.0, point(px(400.0), px(0.0)));
        assert_eq!(samples.velocity(), (0.0, 0.0));
        samples.push(550.0, point(px(410.0), px(-5.0)));
        assert_eq!(samples.velocity(), (200.0, -100.0));
    }
}
