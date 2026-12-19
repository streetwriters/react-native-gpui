//! Where each scroll view is scrolled to, as the renderer holds it.
//!
//! Fabric's copy of a scroll offset follows scrolling by `SCROLL_STATE_SYNC_DELAY`,
//! because a commit per wheel tick is too costly. A measurement reads that copy,
//! so one taken while scrolling, or just after, is off by what scrolled since. The
//! node publishes every offset here as it changes, and the measurement asks how far
//! the live offset is ahead of the copy it read.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

static OFFSETS: Mutex<BTreeMap<i32, (f32, f32)>> = Mutex::new(BTreeMap::new());

fn offsets() -> MutexGuard<'static, BTreeMap<i32, (f32, f32)>> {
    OFFSETS.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) fn publish(tag: i32, x: f32, y: f32) {
    offsets().insert(tag, (x, y));
}

pub(crate) fn remove(tag: i32) {
    offsets().remove(&tag);
}

/// How far the live offset of scroll view `tag` is ahead of `fabric`, the offset
/// Fabric holds for it. `None` when the renderer has not scrolled that view.
pub(crate) fn unsynced_offset(tag: i32, fabric: (f32, f32)) -> Option<(f32, f32)> {
    let (x, y) = *offsets().get(&tag)?;
    Some((x - fabric.0, y - fabric.1))
}

/// `NativeDOM` calls this from the JS thread for each scroll view above a node
/// it measures. Writes the distance into `dx` and `dy` and returns true when the
/// renderer has scrolled that view.
///
/// # Safety
/// `dx` and `dy` must be valid for writes.
#[no_mangle]
pub unsafe extern "C" fn rn_gpui_live_scroll_delta(
    tag: i32,
    fabric_x: f32,
    fabric_y: f32,
    dx: *mut f32,
    dy: *mut f32,
) -> bool {
    let Some((x, y)) = unsynced_offset(tag, (fabric_x, fabric_y)) else {
        return false;
    };
    // SAFETY: the caller guarantees both pointers are writable.
    unsafe {
        *dx = x;
        *dy = y;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    // Tags no other test in this binary mounts, since the table is process-wide.
    const TAG: i32 = 9_000_001;

    #[test]
    fn a_published_offset_is_ahead_of_fabric_by_the_distance_scrolled_since() {
        publish(TAG, 0.0, 120.0);
        assert_eq!(unsynced_offset(TAG, (0.0, 0.0)), Some((0.0, 120.0)));
        assert_eq!(unsynced_offset(TAG, (0.0, 100.0)), Some((0.0, 20.0)));
        remove(TAG);
    }

    #[test]
    fn nothing_is_unsynced_once_fabric_has_caught_up() {
        publish(TAG + 1, 4.0, 120.0);
        assert_eq!(unsynced_offset(TAG + 1, (4.0, 120.0)), Some((0.0, 0.0)));
        remove(TAG + 1);
    }

    #[test]
    fn a_later_offset_replaces_the_earlier_one() {
        publish(TAG + 2, 0.0, 10.0);
        publish(TAG + 2, 0.0, 30.0);
        assert_eq!(unsynced_offset(TAG + 2, (0.0, 0.0)), Some((0.0, 30.0)));
        remove(TAG + 2);
    }

    #[test]
    fn a_removed_or_never_scrolled_view_has_no_live_offset() {
        publish(TAG + 3, 0.0, 10.0);
        remove(TAG + 3);
        assert_eq!(unsynced_offset(TAG + 3, (0.0, 0.0)), None);
        assert_eq!(unsynced_offset(TAG + 4, (0.0, 0.0)), None);
    }

    use crate::frame::FrameHook;
    use crate::host::Host;
    use crate::store::{
        LayoutEventOwner, OverlayHost, StoreGlobal, SurfaceRootView, ViewStore, APP_SURFACE_ID,
    };
    use gpui::{
        point, px, size, AnyWindowHandle, AppContext as _, Entity, PlatformInput, ScrollDelta,
        ScrollEvent, TestAppContext,
    };
    use rn_gpui_sys::ffi::{MountBatch, MountKind, MountOp, ParagraphFlat, RectF, ViewPropsFlat};

    const ROW_HEIGHT: f32 = 50.0;

    fn op(
        kind: MountKind,
        tag: i32,
        parent_tag: i32,
        component: &'static str,
        frame: RectF,
    ) -> MountOp {
        MountOp {
            kind,
            tag,
            parent_tag,
            index: 0,
            component: component.into(),
            frame,
            props_changed: true,
            view: ViewPropsFlat {
                opacity: 1.0,
                ..Default::default()
            },
            extension_props_json: String::new(),
            host_index: -1,
            host_props_handle: 0,
            host_emitter_handle: 0,
            host_changed: 0,
            host_changed_more: Vec::new(),
            has_paragraph: false,
            paragraph: ParagraphFlat::default(),
            layout_changed: false,
            layout_patch: 0,
        }
    }

    fn frame(y: f32, h: f32) -> RectF {
        RectF {
            x: 0.0,
            y,
            w: 200.0,
            h,
        }
    }

    fn apply(cx: &mut TestAppContext, store: &Entity<ViewStore>, ops: Vec<MountOp>) {
        store.update(cx, |store, cx| {
            store.apply_batch(
                MountBatch {
                    surface_id: APP_SURFACE_ID,
                    ops,
                    ..Default::default()
                },
                cx,
            );
        });
    }

    /// A 200 x 100 window holding a scroll view of four 50 px rows. Its tag is the
    /// test's own: the offset table is process-wide and tests run in parallel.
    fn window_with_a_scroll_view(
        cx: &mut TestAppContext,
        tag: i32,
    ) -> (Entity<ViewStore>, AnyWindowHandle) {
        crate::builtins::scrollview::register();
        let overlay_host = cx.new(|_| OverlayHost::new());
        let window = cx.open_window(size(px(200.0), px(100.0)), {
            let overlay_host = overlay_host.clone();
            move |_, _| SurfaceRootView::new(APP_SURFACE_ID).with_overlay_host(overlay_host)
        });
        let root = window.root(cx).expect("surface root exists");
        let any_window: AnyWindowHandle = window.into();
        let host = Host::test_stub();
        let frame_hook = FrameHook::new(host.clone());
        let store = cx.new(|_| {
            ViewStore::new(
                host,
                any_window,
                frame_hook,
                overlay_host,
                LayoutEventOwner::ShadowTree,
            )
        });
        cx.update(|cx| cx.set_global(StoreGlobal(store.clone())));
        store.update(cx, |store, _| store.register_root(APP_SURFACE_ID, root));

        let mut scroll = op(MountKind::Create, tag, -1, "ScrollView", frame(0.0, 100.0));
        scroll.extension_props_json = r#"{"contentWidth":200,"contentHeight":200}"#.into();
        let mut ops = vec![
            scroll,
            op(MountKind::Insert, tag, -1, "ScrollView", frame(0.0, 100.0)),
        ];
        for row in 0..4 {
            let row_tag = tag + 1 + row;
            let rect = frame(row as f32 * ROW_HEIGHT, ROW_HEIGHT);
            ops.push(op(MountKind::Create, row_tag, -1, "View", rect));
            let mut insert = op(MountKind::Insert, row_tag, tag, "View", rect);
            insert.index = row;
            ops.push(insert);
        }
        apply(cx, &store, ops);
        draw(cx, any_window);
        (store, any_window)
    }

    fn draw(cx: &mut TestAppContext, window: AnyWindowHandle) {
        cx.update_window(window, |_, window, cx| window.draw(cx).clear(cx))
            .unwrap();
    }

    fn move_pointer(cx: &mut TestAppContext, window: AnyWindowHandle, y: f32) {
        cx.update_window(window, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::MouseMove(gpui::MouseMoveEvent {
                    position: point(px(20.0), px(y)),
                    pressed_button: None,
                    ..Default::default()
                }),
                cx,
            );
        })
        .unwrap();
    }

    fn wheel_down(cx: &mut TestAppContext, window: AnyWindowHandle, y: f32, by: f32) {
        cx.update_window(window, |_, window, cx| {
            window.dispatch_event(
                PlatformInput::Scroll(ScrollEvent {
                    position: point(px(20.0), px(y)),
                    delta: ScrollDelta::Pixels(point(px(0.0), px(-by))),
                    modifiers: Default::default(),
                    touch_phase: gpui::TouchPhase::Moved,
                    source: gpui::ScrollSource::Pointer,
                }),
                cx,
            );
        })
        .unwrap();
    }

    fn deepest_hovered(cx: &mut TestAppContext, store: &Entity<ViewStore>) -> Option<i32> {
        cx.read_entity(store, |store, _| store.hovered.borrow().first().copied())
    }

    #[gpui::test]
    fn a_wheel_scroll_is_live_at_once_and_gone_when_the_scroll_view_unmounts(
        cx: &mut TestAppContext,
    ) {
        let scroll_view = 9_100;
        let (store, window) = window_with_a_scroll_view(cx, scroll_view);
        assert_eq!(unsynced_offset(scroll_view, (0.0, 0.0)), None);

        // The clock has not moved, so Fabric's copy of the offset (which follows
        // by `SCROLL_STATE_SYNC_DELAY`) is still where it started.
        wheel_down(cx, window, 20.0, 30.0);
        assert_eq!(unsynced_offset(scroll_view, (0.0, 0.0)), Some((0.0, 30.0)));
        wheel_down(cx, window, 20.0, 20.0);
        assert_eq!(unsynced_offset(scroll_view, (0.0, 0.0)), Some((0.0, 50.0)));
        assert_eq!(unsynced_offset(scroll_view, (0.0, 30.0)), Some((0.0, 20.0)));

        let mut remove = op(
            MountKind::Remove,
            scroll_view,
            -1,
            "ScrollView",
            frame(0.0, 100.0),
        );
        remove.index = 0;
        let delete = op(
            MountKind::Delete,
            scroll_view,
            -1,
            "ScrollView",
            frame(0.0, 100.0),
        );
        apply(cx, &store, vec![remove, delete]);
        cx.run_until_parked();
        assert_eq!(unsynced_offset(scroll_view, (0.0, 0.0)), None);
    }

    #[gpui::test]
    fn a_parked_pointer_hovers_what_a_wheel_scroll_brings_under_it(cx: &mut TestAppContext) {
        let scroll_view = 9_200;
        let (store, window) = window_with_a_scroll_view(cx, scroll_view);
        move_pointer(cx, window, 20.0);
        assert_eq!(deepest_hovered(cx, &store), Some(scroll_view + 1));

        wheel_down(cx, window, 20.0, ROW_HEIGHT);
        cx.run_until_parked();
        draw(cx, window);
        cx.update_window(window, |_, window, cx| window.simulate_next_frame(cx))
            .unwrap();
        cx.run_until_parked();

        assert_eq!(
            deepest_hovered(cx, &store),
            Some(scroll_view + 2),
            "the second row scrolled under a pointer that did not move"
        );
    }
}
