//! Moving views from native code: a view drawn away from its layout, a scroll
//! view's offset, and a view kept to be painted after React removed it.

use crate::node_view::RNNodeView;
use crate::store::store_from;
use gpui::{
    div, px, AnyElement, App, Bounds, Element, ElementId, Entity, GlobalElementId,
    InspectorElementId, InteractiveElement as _, IntoElement, LayoutId, ParentElement as _, Pixels,
    Point, Styled as _, TransformationMatrix, Window,
};
use rn_gpui_sys::ffi::RectF;
use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock};

/// Where and how a view is drawn, on top of its own style. Layout does not
/// change; hit testing follows what is drawn.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement {
    /// Added to the view's position, in its parent's points.
    pub offset: (f32, f32),
    /// Applied about the view's centre.
    pub scale: (f32, f32),
    pub opacity: f32,
    /// Drawn after its siblings.
    pub raised: bool,
}

impl Default for Placement {
    fn default() -> Self {
        Self {
            offset: (0.0, 0.0),
            scale: (1.0, 1.0),
            opacity: 1.0,
            raised: false,
        }
    }
}

impl Placement {
    /// The matrix for a view of `size`, both in the space it is painted in.
    pub(crate) fn matrix(
        &self,
        size: (f32, f32),
        scale: (f32, f32),
    ) -> Option<TransformationMatrix> {
        if self.offset == (0.0, 0.0) && self.scale == (1.0, 1.0) {
            return None;
        }
        let scaled = TransformationMatrix {
            rotation_scale: [[self.scale.0, 0.0], [0.0, self.scale.1]],
            translation: [0.0, 0.0],
        };
        let mut matrix = TransformationMatrix::about(size.0 / 2.0, size.1 / 2.0, scaled);
        matrix.translation[0] += self.offset.0 * scale.0;
        matrix.translation[1] += self.offset.1 * scale.1;
        Some(matrix)
    }
}

/// Draws a mounted view at `placement`, or where its layout has it. Takes effect
/// once the current update has finished.
pub fn place_view(tag: i32, placement: Option<Placement>, cx: &mut App) {
    cx.defer(move |cx| {
        let Some(node) = store_from(cx).and_then(|store| store.read(cx).nodes.get(&tag).cloned())
        else {
            return;
        };
        let placement = placement.filter(|placement| *placement != Placement::default());
        let before = node.read(cx).placement();
        if before == placement {
            return;
        }
        node.update(cx, |node, cx| {
            node.set_placement(placement);
            cx.notify();
        });
        let raised = |placement: Option<Placement>| placement.is_some_and(|it| it.raised);
        if raised(before) != raised(placement) {
            if let Some(parent) = node.read(cx).parent.as_ref().and_then(|it| it.upgrade()) {
                parent.update(cx, |_, cx| cx.notify());
            }
        }
    });
}

/// How to move a scroll view.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ScrollMove {
    /// To an offset, as `scrollTo` does.
    To { x: f32, y: f32, animated: bool },
    /// By a distance the content moved, so what is shown stays: no event is sent
    /// and a scroll in progress goes on.
    By { x: f32, y: f32 },
}

/// Moves a scroll view, once the current update has finished.
pub fn scroll_view(tag: i32, movement: ScrollMove, cx: &mut App) {
    cx.defer(move |cx| {
        let Some(store) = store_from(cx) else {
            return;
        };
        let (node, host) = {
            let store = store.read(cx);
            (store.nodes.get(&tag).cloned(), store.host.clone())
        };
        if let Some(node) = node {
            node.update(cx, |node, cx| node.move_scroll(movement, host, cx));
        }
    });
}

/// The offset a scroll view shows, in points.
pub fn scroll_offset(tag: i32, cx: &App) -> Option<(f32, f32)> {
    let store = store_from(cx)?;
    let node = store.read(cx).nodes.get(&tag)?.read(cx);
    node.scroll.as_ref()?;
    let offset = node.scroll_offset();
    Some((offset.x, offset.y))
}

/// Hears about scroll views. A scroll view may be borrowed while these run:
/// move views with [`place_view`].
pub trait ScrollObserver: Send + Sync + 'static {
    /// The content of `tag` is now scrolled to `offset`.
    fn scrolled(&self, _tag: i32, _offset: (f32, f32), _cx: &mut App) {}

    /// Two fingers on a touchpad pulled the content of `tag` past its start, by
    /// `distance` more points.
    fn pulled(&self, _tag: i32, _distance: f32, _cx: &mut App) {}

    /// The fingers left the touchpad.
    fn released(&self, _tag: i32, _cx: &mut App) {}
}

fn scroll_observers() -> &'static Mutex<Vec<Arc<dyn ScrollObserver>>> {
    static OBSERVERS: OnceLock<Mutex<Vec<Arc<dyn ScrollObserver>>>> = OnceLock::new();
    OBSERVERS.get_or_init(Mutex::default)
}

/// Registers `observer` for every scroll view.
pub fn register_scroll_observer(observer: Arc<dyn ScrollObserver>) {
    scroll_observers()
        .lock()
        .expect("scroll observers poisoned")
        .push(observer);
}

fn each_scroll_observer(mut tell: impl FnMut(&dyn ScrollObserver)) {
    let observers = scroll_observers()
        .lock()
        .expect("scroll observers poisoned")
        .clone();
    for observer in observers {
        tell(&*observer);
    }
}

/// A scroll view's content moved to `offset`.
pub(crate) fn scrolled(tag: i32, offset: Point<f32>, cx: &mut App) {
    crate::loom::scrolled(tag, offset);
    each_scroll_observer(|observer| observer.scrolled(tag, (offset.x, offset.y), cx));
}

pub(crate) fn pulled(tag: i32, distance: f32, cx: &mut App) {
    each_scroll_observer(|observer| observer.pulled(tag, distance, cx));
}

pub(crate) fn pull_released(tag: i32, cx: &mut App) {
    each_scroll_observer(|observer| observer.released(tag, cx));
}

/// Where a mounted view is drawn on its surface, and the surface's id.
pub fn view_bounds(tag: i32, cx: &App) -> Option<(i32, RectF)> {
    let store = store_from(cx)?;
    let node = store.read(cx).nodes.get(&tag)?.read(cx);
    Some((node.surface_id, bounds_of(node, cx)))
}

fn bounds_of(node: &RNNodeView, cx: &App) -> RectF {
    let origin = node.absolute_origin(cx);
    let (scale_x, scale_y) = node.cumulative_scale(cx);
    let (x, y, w, h) = node.transformed_bounds(
        cx,
        (
            f32::from(origin.x),
            f32::from(origin.y),
            node.frame.w * scale_x,
            node.frame.h * scale_y,
        ),
    );
    RectF { x, y, w, h }
}

/// A view and what is in it, kept so it can still be painted after React has
/// removed it.
#[derive(Clone)]
pub struct HeldView {
    node: Entity<RNNodeView>,
    pub tag: i32,
    pub surface_id: i32,
    /// Where it was drawn on its surface when it was taken hold of.
    pub bounds: RectF,
}

/// Takes hold of a mounted view.
pub fn hold_view(tag: i32, cx: &App) -> Option<HeldView> {
    let store = store_from(cx)?;
    let entity = store.read(cx).nodes.get(&tag)?.clone();
    let node = entity.read(cx);
    let (surface_id, bounds) = (node.surface_id, bounds_of(node, cx));
    Some(HeldView {
        node: entity,
        tag,
        surface_id,
        bounds,
    })
}

impl HeldView {
    /// Whether React still has the view mounted. It is then painted in its place
    /// and must not be painted a second time.
    pub fn is_mounted(&self, cx: &App) -> bool {
        store_from(cx)
            .and_then(|store| store.read(cx).nodes.get(&self.tag).cloned())
            .is_some_and(|node| node == self.node)
    }

    /// The view as an element for a [`SurfaceLayer`], filling `bounds` of the
    /// surface. It takes no pointer input.
    pub fn element(&self, bounds: RectF, opacity: f32, cx: &App) -> AnyElement {
        let node = self.node.read(cx);
        let frame = node.frame;
        let held = Held {
            child: div()
                .absolute()
                .left(px(-frame.x))
                .top(px(-frame.y))
                .size_0()
                .child(self.node.clone())
                .into_any_element(),
            scale: (
                bounds.w / frame.w.max(f32::EPSILON),
                bounds.h / frame.h.max(f32::EPSILON),
            ),
            opacity,
        };
        div()
            .id(("held-view", self.tag as usize))
            .absolute()
            .left(px(bounds.x))
            .top(px(bounds.y))
            .size_0()
            .child(held)
            .into_any_element()
    }
}

struct Held {
    child: AnyElement,
    scale: (f32, f32),
    opacity: f32,
}

impl Held {
    fn matrix(&self, origin: Point<Pixels>) -> TransformationMatrix {
        TransformationMatrix::about(
            f32::from(origin.x),
            f32::from(origin.y),
            TransformationMatrix {
                rotation_scale: [[self.scale.0, 0.0], [0.0, self.scale.1]],
                translation: [0.0, 0.0],
            },
        )
    }
}

impl IntoElement for Held {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for Held {
    type RequestLayoutState = ();
    type PrepaintState = ();

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        (self.child.request_layout(window, cx), ())
    }

    fn prepaint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        window: &mut Window,
        cx: &mut App,
    ) -> Self::PrepaintState {
        let child = &mut self.child;
        window.without_hitboxes(|window| child.prepaint(window, cx));
    }

    fn paint(
        &mut self,
        _id: Option<&GlobalElementId>,
        _inspector_id: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _request_layout: &mut Self::RequestLayoutState,
        _prepaint: &mut Self::PrepaintState,
        window: &mut Window,
        cx: &mut App,
    ) {
        // The child's own origin is the held view's corner less its frame.
        let matrix = self.matrix(bounds.origin);
        let opacity = self.opacity;
        let child = &mut self.child;
        window.with_transformation(matrix, |window| {
            window.with_effect_group(opacity, |window| child.paint(window, cx));
        });
    }
}

/// Draws over everything a surface's tree shows.
pub trait SurfaceLayer: Send + Sync + 'static {
    /// The step of a frame, and the place to move views and scroll. Returns
    /// whether anything on `surface_id` still changes: it is asked again for the
    /// next frame while it does. [`refresh_surface_layers`] starts it.
    fn advance(&self, surface_id: i32, cx: &mut App) -> bool;

    /// The layer's elements on `surface_id` now, laid out from its corner. Runs
    /// while the surface renders, so it only reads.
    fn elements(&self, surface_id: i32, window: &mut Window, cx: &mut App) -> Vec<AnyElement>;
}

fn layers() -> &'static Mutex<Vec<Arc<dyn SurfaceLayer>>> {
    static LAYERS: OnceLock<Mutex<Vec<Arc<dyn SurfaceLayer>>>> = OnceLock::new();
    LAYERS.get_or_init(Mutex::default)
}

/// Registers `layer`, drawn over those registered before it.
///
/// Called from a module's `rn_gpui_register()`, before the runtime starts.
pub fn register_surface_layer(layer: Arc<dyn SurfaceLayer>) {
    layers()
        .lock()
        .expect("surface layers poisoned")
        .push(layer);
}

/// What the layers draw over `surface_id`.
pub(crate) fn surface_layers(
    surface_id: i32,
    window: &mut Window,
    cx: &mut App,
) -> Vec<AnyElement> {
    let layers = layers().lock().expect("surface layers poisoned").clone();
    layers
        .iter()
        .flat_map(|layer| layer.elements(surface_id, window, cx))
        .collect()
}

/// Whether a layer still changes `surface_id`.
fn advance_layers(surface_id: i32, cx: &mut App) -> bool {
    let layers = layers().lock().expect("surface layers poisoned").clone();
    let mut changes = false;
    for layer in layers {
        changes |= layer.advance(surface_id, cx);
    }
    let root = store_from(cx).and_then(|store| store.read(cx).roots.get(&surface_id).cloned());
    let Some(root) = root else {
        return false;
    };
    root.update(cx, |_, cx| cx.notify());
    changes
}

thread_local! {
    /// The surfaces whose layers are being advanced.
    static ADVANCING: RefCell<HashSet<i32>> = RefCell::default();
}

/// Advances and draws the layers of a surface once the current update has
/// finished, and on every frame after it while they change something.
pub fn refresh_surface_layers(surface_id: i32, cx: &mut App) {
    if !ADVANCING.with_borrow_mut(|surfaces| surfaces.insert(surface_id)) {
        return;
    }
    // A timer, as for native animations: a window that is not presented gets no
    // frame callbacks.
    cx.spawn(async move |cx| {
        while cx.update(|cx| {
            let changes = advance_layers(surface_id, cx);
            if !changes {
                ADVANCING.with_borrow_mut(|surfaces| surfaces.remove(&surface_id));
            }
            changes
        }) {
            cx.background_executor()
                .timer(crate::frame::tick_interval())
                .await;
        }
    })
    .detach();
}

/// Runs `task` on the main thread, after what was sent to it before. Any thread.
pub fn on_main_thread(task: impl FnOnce(&mut App) + Send + 'static) {
    crate::desktop::post_to_main(Box::new(task));
}

#[cfg(test)]
mod tests {
    use super::Placement;
    use gpui::{point, px};

    #[test]
    fn a_placement_scales_about_the_centre_and_then_moves() {
        let placement = Placement {
            offset: (10.0, 0.0),
            scale: (2.0, 1.0),
            ..Default::default()
        };
        let matrix = placement.matrix((40.0, 20.0), (1.0, 1.0)).unwrap();
        let corner = matrix.transform_logical_point(point(px(0.0), px(0.0)));
        assert_eq!((f32::from(corner.x), f32::from(corner.y)), (-10.0, 0.0));
        let centre = matrix.transform_logical_point(point(px(20.0), px(10.0)));
        assert_eq!((f32::from(centre.x), f32::from(centre.y)), (30.0, 10.0));
        assert!(Placement::default()
            .matrix((40.0, 20.0), (1.0, 1.0))
            .is_none());
    }
}
