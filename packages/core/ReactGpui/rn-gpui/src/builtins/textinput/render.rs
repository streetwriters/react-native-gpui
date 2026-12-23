// core-private: these functions read `RNNodeView` state (`input_selection`,

use gpui::{div, prelude::*, px, Div, Entity, ParentElement, Stateful};
use rn_gpui_sys::ffi::{ParagraphFlat, RectF};

use crate::builtins::textinput::input::{
    caret_offset, input_map, selected_range, single_line_width, text_top,
};
use crate::node_view::RNNodeView;
use crate::text::{TextMap, TextRect};

pub(crate) fn paragraph_content(
    node: &RNNodeView,
    element: Stateful<Div>,
    paragraph: &ParagraphFlat,
    scale: (f32, f32),
    frame: RectF,
) -> Stateful<Div> {
    let (scale_x, scale_y) = scale;
    let insets = node.view.content_insets;
    let left = insets.left * scale_x;
    let top = insets.top * scale_y;
    let viewport_width = (frame.w * scale_x - left - insets.right * scale_x).max(0.0);
    let viewport_height = (frame.h * scale_y - top - insets.bottom * scale_y).max(0.0);
    let mut paragraph = paragraph.clone();
    paragraph.max_lines = 0;
    paragraph.ellipsize = 0;
    // The placeholder is not the input's text, so this maps what is painted.
    let multiline = node.input().multiline;
    let natural = TextMap::new(
        &paragraph,
        if multiline { viewport_width } else { f32::MAX },
    );
    let Some(natural) = natural else {
        return element;
    };
    let (width, height, offset) = if multiline {
        (
            viewport_width,
            viewport_height.max(natural.height()),
            -node.input().scroll_y * scale_y,
        )
    } else {
        (
            single_line_width(&natural, viewport_width),
            viewport_height,
            // Centred vertically, as on iOS and Android.
            ((viewport_height - natural.height()) / 2.0).max(0.0),
        )
    };
    element.child(
        div()
            .absolute()
            .left(px(left))
            .top(px(top))
            .w(px(viewport_width))
            .h(px(viewport_height))
            .overflow_hidden()
            .child(
                div()
                    .absolute()
                    .left(px(-node.input().scroll_x * scale_x))
                    .top(px(offset))
                    .w(px(width))
                    .h(px(height))
                    .child(crate::text::paragraph_element(
                        &paragraph, width, height, None,
                    )),
            ),
    )
}

/// Fabric measured the text inside the padding and border, so it is laid out
/// and painted in that content box, not across the whole frame.
/// With `overlay`, the text is not a child of `element` but returned for the
/// caller to paint over it with [`crate::text::ParagraphOverlay`].
pub(crate) fn plain_paragraph(
    node: &RNNodeView,
    element: Stateful<Div>,
    paragraph: &ParagraphFlat,
    scale: (f32, f32),
    frame: RectF,
    overlay: bool,
    prepared: Option<&crate::text::PreparedParagraph>,
) -> (Stateful<Div>, Option<crate::text::ParagraphOverlayParts>) {
    let (scale_x, scale_y) = scale;
    let insets = node.view.content_insets;
    let left = insets.left * scale_x;
    let top = insets.top * scale_y;
    let width = (frame.w * scale_x - left - insets.right * scale_x).max(0.0);
    let height = (frame.h * scale_y - top - insets.bottom * scale_y).max(0.0);
    let highlights: Vec<_> =
        if crate::builtins::text_select::is_selectable(node) && !node.text_selection.is_empty() {
            let unscaled_width = (frame.w - insets.left - insets.right).max(0.0);
            let mut unscaled = paragraph.clone();
            for fragment in &mut unscaled.fragments {
                fragment.font_size /= scale_y.max(0.0001);
                fragment.line_height /= scale_y.max(0.0001);
                fragment.letter_spacing /= scale_x.max(0.0001);
            }
            crate::text::text_range_rects(&unscaled, unscaled_width, node.text_selection.clone())
        } else {
            Vec::new()
        };
    let element = element.children(highlights.into_iter().map(|(x, y, w, h)| {
        div()
            .absolute()
            .left(px(left + x * scale_x))
            .top(px(top + y * scale_y))
            .w(px(w * scale_x))
            .h(px(h * scale_y))
            .bg(gpui::rgba(0x3875d788))
    }));
    if overlay {
        let painter = crate::text::ParagraphPainter::new(paragraph, width, height, prepared);
        let parts = (
            painter,
            gpui::point(px(left), px(top)),
            gpui::size(px(width), px(height)),
        );
        return (element, Some(parts));
    }
    (
        element.child(
            crate::text::paragraph_element(paragraph, width, height, prepared)
                .absolute()
                .left(px(left))
                .top(px(top)),
        ),
        None,
    )
}

/// The caret, the selection and the line under composed text, and the element
/// that takes the platform's text input.
pub(crate) fn caret_canvas(
    node: &RNNodeView,
    element: Stateful<Div>,
    entity: Entity<RNNodeView>,
    scale: (f32, f32),
) -> Stateful<Div> {
    let (scale_x, scale_y) = scale;
    let input = node.input();
    let focus = node.focus_handle.clone();
    let insets = node.view.content_insets;
    let mut selected = Vec::new();
    let mut composed = Vec::new();
    let mut caret = None;
    if let Some(map) = input_map(node) {
        let top = text_top(node, &map);
        let viewport = (node.frame.w - insets.left - insets.right).max(0.0);
        let place = |mut rect: TextRect| {
            rect.x = (rect.x - input.scroll_x + insets.left) * scale_x;
            rect.y = (rect.y + top + insets.top) * scale_y;
            rect.width *= scale_x;
            rect.height *= scale_y;
            rect
        };
        let shown = |range: std::ops::Range<usize>| {
            input.shown_offset(range.start)..input.shown_offset(range.end)
        };
        let selection = selected_range(node);
        if !selection.is_empty() {
            selected.extend(
                map.range_rects(shown(selection), viewport)
                    .into_iter()
                    .map(place),
            );
        }
        if let Some(marked) = input.marked.clone() {
            composed.extend(map.range_rects(shown(marked), 0.0).into_iter().map(place));
        }
        if input.caret_visible && !input.caret_hidden && input.editable {
            let mut rect = map.caret(input.shown_offset(caret_offset(node)));
            // A caret at the very end stays inside the viewport.
            if !input.multiline {
                rect.x = rect.x.min(input.scroll_x + (viewport - 1.0).max(0.0));
            }
            caret = Some(place(rect));
        }
    }
    let text_color = crate::style::color(input.text_color);
    let caret_color = if input.selection_color == 0 {
        text_color
    } else {
        crate::style::color(input.selection_color)
    };
    element.child(
        div().absolute().top_0().left_0().size_full().child(
            gpui::canvas(
                |_bounds, _window, _cx| (),
                move |bounds, _state, window, cx| {
                    let content_box = gpui::Bounds {
                        origin: bounds.origin
                            + gpui::point(px(insets.left * scale_x), px(insets.top * scale_y)),
                        size: gpui::size(
                            (bounds.size.width - px((insets.left + insets.right) * scale_x))
                                .max(px(0.0)),
                            (bounds.size.height - px((insets.top + insets.bottom) * scale_y))
                                .max(px(0.0)),
                        ),
                    };
                    let quad = |rect: &TextRect| gpui::Bounds {
                        origin: bounds.origin + gpui::point(px(rect.x), px(rect.y)),
                        size: gpui::size(px(rect.width), px(rect.height)),
                    };
                    let mask = gpui::ContentMask {
                        bounds: content_box,
                    };
                    window.with_content_mask(Some(mask), |window| {
                        if !focus.as_ref().is_some_and(|focus| focus.is_focused(window)) {
                            return;
                        }
                        for rect in &selected {
                            window.paint_quad(gpui::fill(quad(rect), gpui::rgba(0x3875d788)));
                        }
                        for rect in &composed {
                            let mut line = quad(rect);
                            line.origin.y += line.size.height - px(scale_y.max(1.0));
                            line.size.height = px(scale_y.max(1.0));
                            window.paint_quad(gpui::fill(line, text_color));
                        }
                        if let Some(rect) = &caret {
                            let mut bar = quad(rect);
                            bar.size.width = px(scale_x.max(1.0));
                            window.paint_quad(gpui::fill(bar, caret_color));
                        }
                    });
                    if let Some(focus) = focus.as_ref() {
                        window.handle_input(
                            focus,
                            gpui::ElementInputHandler::new(bounds, entity.clone()),
                            cx,
                        );
                    }
                },
            )
            .size_full(),
        ),
    )
}
