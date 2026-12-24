//! Drawing around a view's own content, for a library whose props belong to every
//! component: shapes behind or in front of the children, an effect over the
//! whole picture, and the presses on it.

use crate::events::{Phase, Target};
use gpui::{
    AnyElement, App, Bounds, Element, ElementId, GlobalElementId, InspectorElementId, IntoElement,
    LayoutId, Pixels, Point, Styled as _, TransformationMatrix, Window,
};
use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::sync::{Arc, Mutex, OnceLock};

pub use crate::events::Phase as PressPhase;

/// Where a decorated view is being painted.
#[derive(Clone, Copy, Debug)]
pub struct DecorationArea {
    /// The view's box in the space being painted.
    pub bounds: Bounds<Pixels>,
    /// The size of one of the view's points there.
    pub scale: (f32, f32),
}

impl DecorationArea {
    /// The view's size in its own points.
    pub fn size(&self) -> (f32, f32) {
        (
            f32::from(self.bounds.size.width) / self.scale.0.max(f32::EPSILON),
            f32::from(self.bounds.size.height) / self.scale.1.max(f32::EPSILON),
        )
    }

    /// Runs `paint` in the view's own points, with the origin at its corner.
    pub fn in_view_space<R>(&self, window: &mut Window, paint: impl FnOnce(&mut Window) -> R) -> R {
        let matrix = TransformationMatrix {
            rotation_scale: [[self.scale.0, 0.0], [0.0, self.scale.1]],
            translation: [
                f32::from(self.bounds.origin.x),
                f32::from(self.bounds.origin.y),
            ],
        };
        window.with_transformation(matrix, paint)
    }
}

/// Draws around the content of the views it decorates, whatever component they
/// are.
pub trait ViewDecorator: Send + Sync + 'static {
    /// Whether the view has a decoration now. Asked each time a view renders.
    fn decorates(&self, tag: i32) -> bool;

    /// Paints over the view's background, behind its children.
    fn paint_below(&self, _tag: i32, _area: &DecorationArea, _: &mut Window, _: &mut App) {}

    /// Paints in front of the view's children.
    fn paint_above(&self, _tag: i32, _area: &DecorationArea, _: &mut Window, _: &mut App) {}

    /// Paints the whole view, which `content` does, through an effect.
    fn paint_view(
        &self,
        _tag: i32,
        _area: &DecorationArea,
        content: &mut dyn FnMut(&mut Window, &mut App),
        window: &mut Window,
        cx: &mut App,
    ) {
        content(window, cx);
    }

    /// Whether `on_press` wants the left presses that begin on the view, decorated
    /// or not.
    fn wants_press(&self, _tag: i32) -> bool {
        false
    }

    /// A press that began on the view or inside it, in the view's own points.
    /// Returns whether the view keeps the press for itself: React Native's touch
    /// is then cancelled, and the rest of the press comes only here.
    fn on_press(&self, _tag: i32, _phase: PressPhase, _x: f32, _y: f32, _cx: &mut App) -> bool {
        false
    }
}

static DECORATORS: OnceLock<Vec<Arc<dyn ViewDecorator>>> = OnceLock::new();
static PENDING: Mutex<Vec<Arc<dyn ViewDecorator>>> = Mutex::new(Vec::new());

/// Registers `decorator`; the first registered draws outermost.
///
/// Called from a module's `rn_gpui_register()`, before the runtime starts.
pub fn register_view_decorator(decorator: Arc<dyn ViewDecorator>) {
    if DECORATORS.get().is_some() {
        log::error!("[extensions] a view decorator was registered after a view rendered");
        return;
    }
    PENDING
        .lock()
        .expect("view decorators poisoned")
        .push(decorator);
}

fn decorators() -> &'static [Arc<dyn ViewDecorator>] {
    DECORATORS
        .get_or_init(|| std::mem::take(&mut *PENDING.lock().expect("view decorators poisoned")))
}

/// The decorators that decorate `tag` now.
pub(crate) fn of(tag: i32) -> Vec<Arc<dyn ViewDecorator>> {
    decorators()
        .iter()
        .filter(|decorator| decorator.decorates(tag))
        .cloned()
        .collect()
}

pub(crate) fn any(tag: i32) -> bool {
    decorators()
        .iter()
        .any(|decorator| decorator.decorates(tag))
}

/// Paints the view again, for a decoration that came, changed or went. Any
/// thread; the views named before the main thread runs are done together.
pub fn invalidate_view(tag: i32) {
    static TAGS: Mutex<Option<HashSet<i32>>> = Mutex::new(None);
    {
        let mut tags = TAGS.lock().expect("invalidated views poisoned");
        if let Some(tags) = tags.as_mut() {
            tags.insert(tag);
            return;
        }
        *tags = Some(HashSet::from([tag]));
    }
    crate::desktop::post_to_main(Box::new(|cx| {
        let tags = TAGS.lock().expect("invalidated views poisoned").take();
        let Some(store) = crate::store::store_from(cx) else {
            return;
        };
        store.update(cx, |store, cx| {
            for tag in tags.into_iter().flatten() {
                store.decoration_changed(tag, cx);
            }
        });
    }));
}

thread_local! {
    /// The decorated views that follow the press being held.
    static PRESSED: RefCell<Vec<(i32, Arc<dyn ViewDecorator>)>> =
        const { RefCell::new(Vec::new()) };
    /// Whether one of them has kept it.
    static KEPT: Cell<bool> = const { Cell::new(false) };
}

/// A left press began, moved or ended at `page`, a point of the surface. Returns
/// what React Native is told of it, if anything.
pub(crate) fn press(
    target: &Target,
    page: Point<Pixels>,
    phase: Phase,
    cx: &mut App,
) -> Option<Phase> {
    if decorators().is_empty() {
        return Some(phase);
    }
    if matches!(phase, Phase::Start) {
        let views = target
            .chain
            .iter()
            .flat_map(|tag| {
                decorators()
                    .iter()
                    .filter(|decorator| decorator.wants_press(*tag))
                    .map(|decorator| (*tag, decorator.clone()))
            })
            .collect();
        PRESSED.with_borrow_mut(|pressed| *pressed = views);
        KEPT.set(false);
    }
    let kept = KEPT.get();
    let views = PRESSED.with_borrow(Clone::clone);
    for (tag, decorator) in views {
        if let Some((local, _)) = crate::events::local_in(cx, tag, page) {
            if decorator.on_press(tag, phase, f32::from(local.x), f32::from(local.y), cx)
                && !KEPT.replace(true)
            {
                PRESSED.with_borrow_mut(|pressed| {
                    pressed.retain(|(other, it)| *other == tag && Arc::ptr_eq(it, &decorator))
                });
                break;
            }
        }
    }
    let ended = matches!(phase, Phase::End | Phase::Cancel);
    let told = match (kept, KEPT.get()) {
        (true, _) => None,
        (false, true) if !ended => Some(Phase::Cancel),
        _ => Some(phase),
    };
    if ended {
        PRESSED.with_borrow_mut(Vec::clear);
        KEPT.set(false);
    }
    told
}

/// The two layers a decorated view paints around its children.
pub(crate) fn layer(
    decorators: &[Arc<dyn ViewDecorator>],
    tag: i32,
    scale: (f32, f32),
    above: bool,
) -> AnyElement {
    let decorators = decorators.to_vec();
    gpui::canvas(
        |_, _, _| (),
        move |bounds, (), window, cx| {
            let area = DecorationArea { bounds, scale };
            for decorator in &decorators {
                if above {
                    decorator.paint_above(tag, &area, window, cx);
                } else {
                    decorator.paint_below(tag, &area, window, cx);
                }
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
    .into_any_element()
}

/// `child` painted through its decorators' `paint_view`.
pub(crate) struct Decorated {
    child: AnyElement,
    tag: i32,
    scale: (f32, f32),
    decorators: Vec<Arc<dyn ViewDecorator>>,
}

impl Decorated {
    pub(crate) fn new(
        child: AnyElement,
        tag: i32,
        scale: (f32, f32),
        decorators: Vec<Arc<dyn ViewDecorator>>,
    ) -> Self {
        Self {
            child,
            tag,
            scale,
            decorators,
        }
    }
}

fn paint_through(
    decorators: &[Arc<dyn ViewDecorator>],
    tag: i32,
    area: &DecorationArea,
    child: &mut AnyElement,
    window: &mut Window,
    cx: &mut App,
) {
    match decorators.split_first() {
        Some((decorator, rest)) => decorator.paint_view(
            tag,
            area,
            &mut |window, cx| paint_through(rest, tag, area, child, window, cx),
            window,
            cx,
        ),
        None => child.paint(window, cx),
    }
}

impl IntoElement for Decorated {
    type Element = Self;

    fn into_element(self) -> Self::Element {
        self
    }
}

impl Element for Decorated {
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
        self.child.prepaint(window, cx);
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
        let area = DecorationArea {
            bounds,
            scale: self.scale,
        };
        let decorators = std::mem::take(&mut self.decorators);
        paint_through(&decorators, self.tag, &area, &mut self.child, window, cx);
    }
}
