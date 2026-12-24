use crate::builtins::textinput::editing::{
    backspace_range, delete_range, next_word, previous_word, sanitized, EditKind, History,
};
use crate::node_view::RNNodeView;
use crate::store::store_from;
use crate::text::{next_grapheme, previous_grapheme, TextMap, TextRect};
use gpui::{
    Bounds, Context, EntityInputHandler, Pixels, Point, TextInputConfiguration, UTF16Selection,
    Window,
};
use std::borrow::Cow;
use std::ops::Range;

/// Replaces `range` of the text, as one step of the undo history.
fn edit(
    this: &mut RNNodeView,
    range: Range<usize>,
    inserted: &str,
    kind: EditKind,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) {
    let input = this.input_mut();
    if range.is_empty() && inserted.is_empty() {
        return;
    }
    input.record_edit(kind);
    let inserted = fit_insert(&input.text, &range, inserted, input.max_length);
    input.text.replace_range(range.clone(), inserted);
    let caret = range.start + inserted.len();
    input.selection = caret..caret;
    input.marked = None;
    input.history.recorded(kind, caret);
    this.sync_input_paragraph();
    emit_change(this, window, cx);
}

/// Goes one step back in the undo history or, with `redo`, one on again.
pub(crate) fn undo(
    this: &mut RNNodeView,
    redo: bool,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) {
    let input = this.input_mut();
    if !input.editable || input.marked.is_some() {
        return;
    }
    if input
        .history
        .step(&mut input.text, &mut input.selection, redo)
    {
        this.sync_input_paragraph();
        emit_change(this, window, cx);
    }
}

fn submit(this: &mut RNNodeView, window: &mut Window, cx: &mut Context<RNNodeView>) {
    if let Some(store) = store_from(cx) {
        store.read(cx).host.dispatch_event(
            this.tag,
            "topSubmitEditing",
            &serde_json::json!({
                "text": this.input().text, "eventCount": this.input().event_count,
            }),
        );
        if this.input().submit_behavior.blurs(this.input().multiline) {
            window.blur(cx);
        }
    }
}

/// The offset a caret key goes to from `from`, or `None` for another key.
fn caret_target(
    this: &RNNodeView,
    key: &str,
    modifiers: &gpui::Modifiers,
    from: usize,
) -> Option<usize> {
    let mac = cfg!(target_os = "macos");
    let input = this.input();
    let text = input.text.as_str();
    let by_word = if mac {
        modifiers.alt
    } else {
        modifiers.control
    };
    let to_edge = mac && modifiers.platform;
    let rows = |by: isize| {
        let Some(map) = input_map(this) else {
            return from;
        };
        let x = input
            .goal_x
            .unwrap_or_else(|| map.caret(input.shown_offset(from)).x);
        input.offset_in_text(text, map.index_rows_away(input.shown_offset(from), by, x))
    };
    let row = || {
        input_map(this).map_or(0..text.len(), |map| {
            let row = map.row_range(input.shown_offset(from));
            input.offset_in_text(text, row.start)..input.offset_in_text(text, row.end)
        })
    };
    let page = || ((viewport_height(this) / input_row_height(this)).floor() as isize - 1).max(1);
    Some(match key {
        "left" if to_edge => row().start,
        "right" if to_edge => row().end,
        // Word ends would show where the spaces of a password are.
        "left" if by_word && input.secure_text => 0,
        "right" if by_word && input.secure_text => text.len(),
        "left" if by_word => previous_word(text, from),
        "right" if by_word => next_word(text, from, cfg!(target_os = "windows")),
        "left" => previous_grapheme(text, from),
        "right" => next_grapheme(text, from),
        "home" if mac || modifiers.control => 0,
        "end" if mac || modifiers.control => text.len(),
        "home" => row().start,
        "end" => row().end,
        "up" if to_edge || !input.multiline => 0,
        "down" if to_edge || !input.multiline => text.len(),
        "up" => rows(-1),
        "down" => rows(1),
        "pageup" if input.multiline => rows(-page()),
        "pagedown" if input.multiline => rows(page()),
        _ => return None,
    })
}

pub(crate) fn handle_key(
    this: &mut RNNodeView,
    keystroke: &gpui::Keystroke,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) -> bool {
    let key = keystroke.key.as_str();
    let modifiers = keystroke.modifiers;
    let mac = cfg!(target_os = "macos");
    // Alt with an arrow goes back and forward in the app on these platforms.
    if !mac && modifiers.alt {
        return false;
    }
    let editable = this.input().editable;
    let primary = if mac {
        modifiers.platform
    } else {
        modifiers.control
    };
    match key {
        "z" if primary && editable => {
            undo(this, modifiers.shift, window, cx);
            return true;
        }
        "y" if !mac && primary && editable => {
            undo(this, true, window, cx);
            return true;
        }
        "backspace" | "delete" if editable => {
            let selection = selected_range(this);
            let text = &this.input().text;
            let by_word = if mac {
                modifiers.alt
            } else {
                modifiers.control
            };
            let range = if !selection.is_empty() {
                selection
            } else if by_word || (mac && modifiers.platform) {
                let arrow = if key == "backspace" { "left" } else { "right" };
                let at = selection.start;
                let to = caret_target(this, arrow, &modifiers, at).unwrap_or(at);
                at.min(to)..at.max(to)
            } else if key == "backspace" {
                backspace_range(text, selection)
            } else {
                delete_range(text, selection)
            };
            edit(this, range, "", EditKind::Delete, window, cx);
            return true;
        }
        "enter" if editable => {
            if this
                .input()
                .submit_behavior
                .inserts_newline(this.input().multiline)
            {
                let range = selected_range(this);
                edit(this, range, "\n", EditKind::Other, window, cx);
            } else {
                submit(this, window, cx);
            }
            return true;
        }
        _ => {}
    }

    let selection = selected_range(this);
    let caret = caret_offset(this);
    // An arrow without Shift leaves a selection at the side it points to.
    let collapses = !modifiers.shift && !selection.is_empty() && !primary && !modifiers.alt;
    let target = match key {
        "left" if collapses => Some(selection.start),
        "right" if collapses => Some(selection.end),
        _ => caret_target(this, key, &modifiers, caret),
    };
    let Some(target) = target else {
        return false;
    };
    let vertical = matches!(key, "up" | "down" | "pageup" | "pagedown") && this.input().multiline;
    let goal_x = vertical
        .then(|| {
            this.input().goal_x.or_else(|| {
                input_map(this).map(|map| map.caret(this.input().shown_offset(caret)).x)
            })
        })
        .flatten();
    let input = this.input_mut();
    if modifiers.shift {
        let anchor = if selection.is_empty() || caret == selection.end {
            selection.start
        } else {
            selection.end
        };
        input.selection_anchor = Some(anchor);
        input.selection = anchor.min(target)..anchor.max(target);
    } else {
        input.selection_anchor = None;
        input.selection = target..target;
    }
    emit_selection(this, window, cx);
    this.input_mut().goal_x = goal_x;
    true
}

/// The end of the selection the caret is at: the one away from the anchor.
pub(crate) fn caret_offset(this: &RNNodeView) -> usize {
    let selection = selected_range(this);
    if this.input().selection_anchor == Some(selection.end) {
        selection.start
    } else {
        selection.end
    }
}

const MENU_CUT: &str = "cut";
const MENU_COPY: &str = "copy";
const MENU_PASTE: &str = "paste";
const MENU_SELECT_ALL: &str = "selectAll";

fn text_menu_model(this: &RNNodeView, can_paste: bool) -> crate::desktop::menu_model::MenuModel {
    use crate::desktop::menu_model::{MenuItemDef, MenuModel, MenuNode};
    let copyable = !selected_range(this).is_empty() && !this.input().secure_text;
    let editable = this.input().editable;
    let item = |id: &str, label: &str, enabled: bool| {
        MenuNode::Item(MenuItemDef {
            id: id.to_string(),
            label: label.to_string(),
            accelerator: None,
            enabled,
            checked: false,
            role: None,
            icon: None,
        })
    };
    let mut items = Vec::new();
    if editable {
        items.push(item(MENU_CUT, "Cut", copyable));
    }
    items.push(item(MENU_COPY, "Copy", copyable));
    if editable {
        items.push(item(MENU_PASTE, "Paste", can_paste));
    }
    items.push(MenuNode::Separator);
    items.push(item(
        MENU_SELECT_ALL,
        "Select All",
        !this.input().text.is_empty(),
    ));
    MenuModel { items }
}

/// Opens the Cut, Copy, Paste and Select All menu over a text input, unless the
/// input hides it. Returns whether a menu was shown.
pub(crate) fn show_text_menu(
    entity: &gpui::Entity<RNNodeView>,
    position: Point<Pixels>,
    window: &mut Window,
    cx: &mut gpui::App,
) -> bool {
    let can_paste = cx
        .read_from_clipboard()
        .is_some_and(|item| item.text().is_some_and(|text| !text.is_empty()));
    let this = entity.read(cx);
    if this.component != "TextInput" || this.input().context_menu_hidden {
        return false;
    }
    let model = text_menu_model(this, can_paste);
    let tag = this.tag;
    let handle = window.window_handle();
    let responder = crate::desktop::context_menu::Responder::callback(Box::new(move |choice| {
        let Some(choice) = choice else {
            return;
        };
        crate::desktop::post_to_main(Box::new(move |cx: &mut gpui::App| {
            let Some(store) = store_from(cx) else {
                return;
            };
            let Some(entity) = store.read(cx).nodes.get(&tag).cloned() else {
                return;
            };
            let _ = handle.update(cx, |_root, window, cx| {
                entity.update(cx, |this, cx| {
                    match choice.as_str() {
                        MENU_CUT => {
                            cut_selection(this, window, cx);
                        }
                        MENU_COPY => {
                            copy_selection(this, cx);
                        }
                        MENU_PASTE => {
                            paste_clipboard(this, window, cx);
                        }
                        MENU_SELECT_ALL => select_all(this, window, cx),
                        _ => {}
                    }
                    cx.notify();
                });
            });
        }));
    }));
    crate::desktop::context_menu::present(
        cx,
        model,
        handle,
        (f32::from(position.x), f32::from(position.y)),
        responder,
    );
    true
}

fn offset_at_point(
    this: &mut RNNodeView,
    point: Point<Pixels>,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) -> usize {
    this.character_index_for_point(point, window, cx)
        .map(|index| byte_at_utf16(&this.input().text, index))
        .unwrap_or(this.input().text.len())
}

/// A double click takes a word, a triple click the line, both all of a password.
pub(crate) fn select_around_point(
    this: &mut RNNodeView,
    point: Point<Pixels>,
    click_count: usize,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) {
    let index = offset_at_point(this, point, window, cx);
    let input = this.input_mut();
    if input.secure_text {
        input.selection = 0..input.text.len();
        input.selection_anchor = None;
    } else {
        let taken = if click_count == 2 {
            crate::text::word_around(&input.text, index)
        } else {
            crate::text::line_around(&input.text, index)
        };
        input.selection_anchor = Some(taken.start);
        input.selection_unit = Some((taken.clone(), click_count));
        input.selection = taken;
    }
    emit_selection(this, window, cx);
}

pub(crate) fn select_at_point(
    this: &mut RNNodeView,
    point: Point<Pixels>,
    extend: bool,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) {
    if this.component != "TextInput" {
        return;
    }
    let index = offset_at_point(this, point, window, cx);
    let anchor = if extend {
        this.input()
            .selection_anchor
            .unwrap_or_else(|| selected_range(this).start)
    } else {
        this.input_mut().selection_unit = None;
        index
    };
    let input = this.input_mut();
    let unit = input.selection_unit.clone().filter(|(taken, _)| {
        taken.end <= input.text.len() && (anchor == taken.start || anchor == taken.end)
    });
    if let Some((taken, click_count)) = unit {
        input.selection = crate::text::dragged_selection(&input.text, &taken, click_count, index);
        input.selection_anchor = Some(if index < taken.start {
            taken.end
        } else {
            taken.start
        });
    } else {
        input.selection_anchor = Some(anchor);
        input.selection = anchor.min(index)..anchor.max(index);
    }
    // The press that focused the input selects everything, not a caret.
    if !extend
        && this
            .input()
            .select_all_until
            .is_some_and(|until| std::time::Instant::now() < until)
    {
        this.input_mut().selection = 0..this.input().text.len();
        this.input_mut().selection_anchor = None;
    }
    emit_selection(this, window, cx);
}

pub(crate) fn select_all(this: &mut RNNodeView, window: &mut Window, cx: &mut Context<RNNodeView>) {
    if this.component != "TextInput" {
        return;
    }
    this.input_mut().selection = 0..this.input().text.len();
    this.input_mut().selection_anchor = None;
    emit_selection(this, window, cx);
}

pub(crate) fn copy_selection(this: &RNNodeView, cx: &mut gpui::App) -> bool {
    if this.component != "TextInput" || this.input().secure_text {
        return false;
    }
    let range = selected_range(this);
    if range.is_empty() {
        return false;
    }
    let text = this.input().text[range].to_string();
    cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
    true
}

pub(crate) fn cut_selection(
    this: &mut RNNodeView,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) -> bool {
    if !this.input().editable || !copy_selection(this, cx) {
        return false;
    }
    let range = selected_range(this);
    edit(this, range, "", EditKind::Other, window, cx);
    true
}

pub(crate) fn paste_clipboard(
    this: &mut RNNodeView,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) -> bool {
    if !this.input().editable {
        return false;
    }
    let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) else {
        return false;
    };
    let text = sanitized(&text, this.input().multiline);
    if text.is_empty() {
        return false;
    }
    let range = selected_range(this);
    edit(this, range, &text, EditKind::Other, window, cx);
    true
}

pub(crate) fn byte_at_utf16(text: &str, offset: usize) -> usize {
    let mut units = 0;
    for (byte, ch) in text.char_indices() {
        if units >= offset {
            return byte;
        }
        let next = units + ch.len_utf16();
        if next > offset {
            return byte;
        }
        units = next;
    }
    text.len()
}

fn utf16_at_byte(text: &str, offset: usize) -> usize {
    let offset = offset.min(text.len());
    text.char_indices()
        .take_while(|(byte, _)| *byte < offset)
        .map(|(_, ch)| ch.len_utf16())
        .sum()
}

fn byte_range(text: &str, range: Range<usize>) -> Range<usize> {
    let start = byte_at_utf16(text, range.start);
    let end = byte_at_utf16(text, range.end.max(range.start));
    start..end.max(start)
}

pub(crate) fn reconcile_selection(
    text: &str,
    current: Range<usize>,
    explicit_utf16: Option<Range<usize>>,
    initialize: bool,
) -> Range<usize> {
    if let Some(selection) = explicit_utf16 {
        byte_range(text, selection)
    } else if initialize {
        text.len()..text.len()
    } else {
        text.floor_char_boundary(current.start)..text.floor_char_boundary(current.end)
    }
}

/// The selection once JS replaced `old` with `new`: a caret keeps its distance
/// from the end, as on iOS, so typing goes on where it was when the app formats
/// or filters what is typed.
fn selection_after_replace(old: &str, new: &str, selection: &Range<usize>) -> Range<usize> {
    if !selection.is_empty() {
        return reconcile_selection(new, selection.clone(), None, false);
    }
    let from_end = old[old.floor_char_boundary(selection.end)..]
        .encode_utf16()
        .count();
    let caret = byte_at_utf16(new, new.encode_utf16().count().saturating_sub(from_end));
    caret..caret
}

pub(crate) fn should_apply_text_update(native_event_count: i32, props_event_count: i32) -> bool {
    props_event_count >= native_event_count
}

fn utf16_range(text: &str, range: Range<usize>) -> Range<usize> {
    utf16_at_byte(text, range.start)..utf16_at_byte(text, range.end)
}

pub(crate) fn selected_range(this: &RNNodeView) -> Range<usize> {
    let input = this.input();
    reconcile_selection(&input.text, input.selection.clone(), None, false)
}

fn replacement_range(
    text: &str,
    selection: &Range<usize>,
    marked: &mut Option<Range<usize>>,
    range_utf16: Option<Range<usize>>,
) -> Range<usize> {
    range_utf16
        .map(|range| byte_range(text, range))
        .or_else(|| marked.take())
        .unwrap_or_else(|| selection.clone())
}

/// The longest prefix of `inserted` that keeps `text` within `max_length`
/// UTF-16 units once `range` is replaced, never splitting a character.
fn fit_insert<'a>(
    text: &str,
    range: &Range<usize>,
    inserted: &'a str,
    max_length: usize,
) -> &'a str {
    if max_length == usize::MAX {
        return inserted;
    }
    let kept =
        utf16_at_byte(text, range.start) + text[range.end.min(text.len())..].encode_utf16().count();
    let mut room = max_length.saturating_sub(kept);
    let mut end = 0;
    while end < inserted.len() {
        let next = next_grapheme(inserted, end);
        let units = inserted[end..next].encode_utf16().count();
        if units > room {
            break;
        }
        room -= units;
        end = next;
    }
    &inserted[..end]
}

/// Text the platform inserts: a line break in the middle of it does not submit.
fn sanitized_input(text: &str, multiline: bool) -> Cow<'_, str> {
    if text.contains(['\n', '\r']) {
        Cow::Owned(sanitized(text, multiline))
    } else {
        Cow::Borrowed(text)
    }
}

fn replace_plain_text(
    text: &mut String,
    selection: &mut Range<usize>,
    marked: &mut Option<Range<usize>>,
    range_utf16: Option<Range<usize>>,
    inserted: &str,
    max_length: usize,
) {
    let range = replacement_range(text, selection, marked, range_utf16);
    let inserted = fit_insert(text, &range, inserted, max_length);
    text.replace_range(range.clone(), inserted);
    let cursor = range.start + inserted.len();
    *selection = cursor..cursor;
    *marked = None;
}

/// `maxLength` does not hold composed text back: it is cut once it is final.
fn replace_marked_text(
    text: &mut String,
    selection: &mut Range<usize>,
    marked: &mut Option<Range<usize>>,
    range_utf16: Option<Range<usize>>,
    inserted: &str,
    selected_range_utf16: Option<Range<usize>>,
) {
    let range = replacement_range(text, selection, marked, range_utf16);
    text.replace_range(range.clone(), inserted);
    let composing = range.start..range.start + inserted.len();
    *marked = (!inserted.is_empty()).then_some(composing.clone());
    *selection = selected_range_utf16
        .map(|selected| {
            let selected = byte_range(inserted, selected);
            range.start + selected.start..range.start + selected.end
        })
        .unwrap_or(composing.end..composing.end);
}

fn clear_text_state(
    text: &mut String,
    selection: &mut Range<usize>,
    marked: &mut Option<Range<usize>>,
) -> bool {
    if text.is_empty() {
        return false;
    }
    text.clear();
    *selection = 0..0;
    *marked = None;
    true
}

fn emit_change(this: &mut RNNodeView, window: &mut Window, cx: &mut Context<RNNodeView>) {
    this.input_mut().event_count += 1;
    this.input_mut().selection_anchor = None;
    this.input_mut().goal_x = None;
    this.input_mut().held_text = None;
    let scrolled_from = this.input().scroll_y;
    keep_caret_visible(this);
    let text = this.input().text.clone();
    let selection = utf16_range(&text, selected_range(this));
    crate::loom::placeholder_shown(this.tag, text.is_empty());
    if let Some(store) = store_from(cx) {
        let host = store.read(cx).host.clone();
        host.dispatch_event(
            this.tag,
            "topChange",
            &serde_json::json!({
                "text": text,
                "eventCount": this.input().event_count,
            }),
        );
        host.dispatch_event(
            this.tag,
            "topSelectionChange",
            &serde_json::json!({"selection": {"start": selection.start, "end": selection.end}}),
        );
        if this.input().scroll_y != scrolled_from {
            host.dispatch_event(this.tag, "topScroll", &scroll_payload(this));
        }
        store.read(cx).frame_hook.arm(window);
    }
    emit_content_size(this, cx);
    this.reset_text_input_caret(cx);
    cx.notify();
}

/// Makes the text composed so far final, after a click or once the input loses
/// the focus.
pub(crate) fn leave_composition(
    this: &mut RNNodeView,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) {
    if this.input().marked.is_none() {
        return;
    }
    this.input_mut().end_composition();
    this.sync_input_paragraph();
    // gpui ends the platform's composition on a click everywhere else.
    #[cfg(target_os = "windows")]
    crate::desktop::platform_window::cancel_composition(window, cx);
    #[cfg(not(target_os = "windows"))]
    let _ = (window, cx);
}

fn emit_selection(this: &mut RNNodeView, window: &mut Window, cx: &mut Context<RNNodeView>) {
    // The input method takes the composed text as final once the caret moves.
    leave_composition(this, window, cx);
    this.input_mut().goal_x = None;
    let scrolled_from = this.input().scroll_y;
    keep_caret_visible(this);
    let selection = utf16_range(&this.input().text, selected_range(this));
    if let Some(store) = store_from(cx) {
        let host = store.read(cx).host.clone();
        host.dispatch_event(
            this.tag,
            "topSelectionChange",
            &serde_json::json!({"selection": {"start": selection.start, "end": selection.end}}),
        );
        if this.input().scroll_y != scrolled_from {
            host.dispatch_event(this.tag, "topScroll", &scroll_payload(this));
        }
        store.read(cx).frame_hook.arm(window);
    }
    this.reset_text_input_caret(cx);
    cx.notify();
}

/// The input's text as it is painted, in the input's own units.
pub(crate) fn input_map(this: &RNNodeView) -> Option<TextMap> {
    let mut paragraph = this.paragraph.clone().unwrap_or_default();
    if paragraph.fragments.is_empty() {
        paragraph.fragments.push(Default::default());
    }
    paragraph.fragments.truncate(1);
    paragraph.fragments[0].text = this.input().shown_text().into_owned();
    paragraph.max_lines = 0;
    paragraph.ellipsize = 0;
    let viewport = viewport_width(this);
    if this.input().multiline {
        return TextMap::new(&paragraph, viewport);
    }
    let map = TextMap::new(&paragraph, f32::MAX)?;
    TextMap::new(&paragraph, single_line_width(&map, viewport))
}

/// The width a single-line input's text is laid out in: its viewport, or more
/// when the text and the caret after it need that.
pub(crate) fn single_line_width(map: &TextMap, viewport: f32) -> f32 {
    viewport.max(map.width() + 2.0)
}

/// The height of the row the caret is in.
pub(crate) fn input_row_height(this: &RNNodeView) -> f32 {
    input_map(this).map_or(14.0 * 1.2, |map| {
        map.caret(this.input().shown_offset(caret_offset(this)))
            .height
    })
}

/// The rectangle of a caret in front of `offset`, from the top left corner of
/// the input's content box.
fn caret_rect(this: &RNNodeView, map: &TextMap, offset: usize) -> TextRect {
    let input = this.input();
    let mut rect = map.caret(input.shown_offset(offset));
    rect.x -= input.scroll_x;
    rect.y += text_top(this, map);
    rect
}

/// Where the text starts below the top of the content box.
pub(crate) fn text_top(this: &RNNodeView, map: &TextMap) -> f32 {
    if this.input().multiline {
        return -this.input().scroll_y;
    }
    ((viewport_height(this) - map.height()) / 2.0).max(0.0)
}

fn viewport_width(this: &RNNodeView) -> f32 {
    (this.frame.w - this.view.content_insets.left - this.view.content_insets.right).max(0.0)
}

fn viewport_height(this: &RNNodeView) -> f32 {
    (this.frame.h - this.view.content_insets.top - this.view.content_insets.bottom).max(0.0)
}

fn multiline_content_height(this: &RNNodeView) -> f32 {
    input_map(this).map_or(0.0, |map| map.height())
}

pub(crate) fn max_scroll_y(this: &RNNodeView) -> f32 {
    (multiline_content_height(this) - viewport_height(this)).max(0.0)
}

fn scroll_payload(this: &RNNodeView) -> serde_json::Value {
    let width =
        (this.frame.w - this.view.content_insets.left - this.view.content_insets.right).max(0.0);
    serde_json::json!({
        "contentOffset": {"x": this.input().scroll_x, "y": this.input().scroll_y},
        "contentSize": {"width": width, "height": multiline_content_height(this)},
        "layoutMeasurement": {"width": width, "height": viewport_height(this)},
    })
}

/// Sets the vertical offset of a multiline input and reports it to `onScroll`
/// when it moved.
pub(crate) fn scroll_input_to(this: &mut RNNodeView, y: f32, cx: &mut Context<RNNodeView>) {
    let next = y.clamp(0.0, max_scroll_y(this));
    if (next - this.input().scroll_y).abs() <= f32::EPSILON {
        return;
    }
    this.input_mut().scroll_y = next;
    if let Some(store) = store_from(cx) {
        store
            .read(cx)
            .host
            .dispatch_event(this.tag, "topScroll", &scroll_payload(this));
    }
    cx.notify();
}

/// Reports the content size to `onContentSizeChange` when it differs from the
/// last report.
fn emit_content_size(this: &mut RNNodeView, cx: &mut Context<RNNodeView>) {
    let Some(map) = input_map(this) else {
        return;
    };
    let width = if this.input().multiline {
        viewport_width(this)
    } else {
        map.width()
    };
    let height = map.height();
    if this.input().content_size == (width, height) {
        return;
    }
    this.input_mut().content_size = (width, height);
    if let Some(store) = store_from(cx) {
        store.read(cx).host.dispatch_event(
            this.tag,
            "topContentSizeChange",
            &serde_json::json!({"contentSize": {"width": width, "height": height}}),
        );
    }
}

/// Brings the scroll offset and the reported content size in line with a text
/// JS set.
pub(crate) fn settle_replaced_text(
    this: &mut RNNodeView,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) {
    if !std::mem::take(&mut this.input_mut().text_replaced) {
        return;
    }
    if this
        .focus_handle
        .as_ref()
        .is_some_and(|handle| handle.is_focused(window))
    {
        keep_caret_visible(this);
    } else {
        this.input_mut().scroll_x = 0.0;
        this.input_mut().scroll_y = 0.0;
    }
    cx.defer_in(window, |this, window, cx| {
        emit_content_size(this, cx);
        if let Some(store) = store_from(cx) {
            store.read(cx).frame_hook.arm(window);
        }
    });
}

pub(crate) fn keep_caret_visible(this: &mut RNNodeView) {
    let Some(map) = input_map(this) else {
        return;
    };
    let caret = map.caret(this.input().shown_offset(caret_offset(this)));
    if this.input().multiline {
        let viewport = viewport_height(this);
        let max = (map.height() - viewport).max(0.0);
        let mut offset = this.input().scroll_y;
        if caret.y < offset {
            offset = caret.y;
        } else if caret.y + caret.height > offset + viewport {
            offset = caret.y + caret.height - viewport;
        }
        this.input_mut().scroll_x = 0.0;
        this.input_mut().scroll_y = offset.clamp(0.0, max);
    } else {
        this.input_mut().scroll_x =
            input_scroll_offset(this.input().scroll_x, caret.x, viewport_width(this));
    }
}

fn input_scroll_offset(current: f32, caret_x: f32, viewport: f32) -> f32 {
    let current = current.max(0.0);
    let viewport = viewport.max(0.0);
    if caret_x < current {
        caret_x.max(0.0)
    } else if caret_x > current + viewport {
        (caret_x - viewport + 1.0).max(0.0)
    } else {
        current
    }
}

pub fn clear_text_input(this: &mut RNNodeView, window: &mut Window, cx: &mut Context<RNNodeView>) {
    if this.component != "TextInput"
        || !{
            let input = this.input_mut();
            clear_text_state(&mut input.text, &mut input.selection, &mut input.marked)
        }
    {
        return;
    }
    this.sync_input_paragraph();
    emit_change(this, window, cx);
}

/// Selects from `args[0]` to `args[1]`, in UTF-16 units as JavaScript counts.
pub fn select_range(
    this: &mut RNNodeView,
    args: &serde_json::Value,
    window: &mut Window,
    cx: &mut Context<RNNodeView>,
) {
    let offset = |index: usize| {
        args.get(index)
            .and_then(serde_json::Value::as_f64)
            .map_or(0, |offset| offset.max(0.0) as usize)
    };
    if this.component != "TextInput" {
        return;
    }
    let selection = byte_range(&this.input().text, offset(0)..offset(1));
    if selection == this.input().selection {
        return;
    }
    this.input_mut().selection_anchor = None;
    this.input_mut().selection = selection;
    emit_selection(this, window, cx);
}

impl EntityInputHandler for RNNodeView {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        actual_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let range = byte_range(&self.input().text, range_utf16);
        *actual_range = Some(utf16_range(&self.input().text, range.clone()));
        let text = &self.input().text[range];
        if self.input().secure_text {
            // One bullet per UTF-16 unit, so the offsets still match the text's.
            return Some(BULLET.to_string().repeat(text.encode_utf16().count()));
        }
        Some(text.to_owned())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: utf16_range(&self.input().text, selected_range(self)),
            reversed: false,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        self.input()
            .marked
            .as_ref()
            .map(|range| utf16_range(&self.input().text, range.clone()))
    }

    fn unmark_text(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.input_mut().end_composition();
        self.sync_input_paragraph();
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.input().editable {
            return;
        }
        // An input method reports the end of a composition this way, also of one
        // the input has already made final.
        if text.is_empty() && range_utf16.is_none() && self.input().marked.is_none() {
            return;
        }
        if !self.input().multiline && matches!(text, "\n" | "\r" | "\r\n") {
            submit(self, window, cx);
            return;
        }
        let text = sanitized_input(text, self.input().multiline);
        let max_length = self.input().max_length;
        let input = self.input_mut();
        if input.marked.is_none() {
            input.record_edit(EditKind::Type);
        }
        replace_plain_text(
            &mut input.text,
            &mut input.selection,
            &mut input.marked,
            range_utf16,
            &text,
            max_length,
        );
        let caret = input.selection.end;
        input.history.recorded(EditKind::Type, caret);
        self.sync_input_paragraph();
        emit_change(self, window, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.input().editable {
            return;
        }
        let input = self.input_mut();
        if input.marked.is_none() {
            input.record_edit(EditKind::Other);
        }
        replace_marked_text(
            &mut input.text,
            &mut input.selection,
            &mut input.marked,
            range_utf16,
            new_text,
            new_selected_range_utf16,
        );
        self.sync_input_paragraph();
        emit_change(self, window, cx);
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let map = input_map(self)?;
        let range = byte_range(&self.input().text, range_utf16);
        let start = caret_rect(self, &map, range.start);
        let end = caret_rect(self, &map, range.end);
        let (scale_x, scale_y) = self.cumulative_scale(cx);
        // The input method asks about one row at a time; a range that goes on
        // past it is answered with the part in its first row.
        let width = if end.y == start.y {
            (end.x - start.x).max(0.0)
        } else {
            (viewport_width(self) - start.x).max(0.0)
        };
        let insets = self.view.content_insets;
        Some(Bounds {
            origin: element_bounds.origin
                + gpui::point(
                    gpui::px((insets.left + start.x) * scale_x),
                    gpui::px((insets.top + start.y) * scale_y),
                ),
            size: gpui::size(gpui::px(width * scale_x), gpui::px(start.height * scale_y)),
        })
    }

    fn character_index_for_point(
        &mut self,
        point: Point<Pixels>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<usize> {
        let origin = self.absolute_origin(cx);
        let (scale_x, scale_y) = self.cumulative_scale(cx);
        let map = input_map(self)?;
        let insets = self.view.content_insets;
        let x = f32::from(point.x - origin.x) / scale_x.max(0.0001) - insets.left
            + self.input().scroll_x;
        let y =
            f32::from(point.y - origin.y) / scale_y.max(0.0001) - insets.top - text_top(self, &map);
        let text = &self.input().text;
        let offset = self.input().offset_in_text(text, map.index_at(x, y));
        Some(utf16_at_byte(text, offset))
    }

    fn set_selected_text_range(
        &mut self,
        range_utf16: Range<usize>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.input_mut().selection = byte_range(&self.input().text, range_utf16);
        self.input_mut().selection_anchor = None;
        emit_selection(self, _window, cx);
    }

    fn text_length_utf16(
        &mut self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        Some(self.input().text.encode_utf16().count())
    }

    fn accepts_text_input(&self, _window: &mut Window, _cx: &mut Context<Self>) -> bool {
        self.input().editable
    }

    fn text_input_configuration(
        &mut self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> TextInputConfiguration {
        TextInputConfiguration::default()
    }
}

#[cfg(test)]
mod tests {
    use super::{
        byte_at_utf16, clear_text_state, input_scroll_offset, reconcile_selection,
        replace_marked_text, replace_plain_text, selection_after_replace, should_apply_text_update,
        utf16_at_byte,
    };

    #[test]
    fn utf16_offsets_round_trip_as_unicode_scalar_boundaries() {
        let text = "a😀é";
        for offset in [0, 1, 3, 4] {
            let byte = byte_at_utf16(text, offset);
            assert_eq!(utf16_at_byte(text, byte), offset);
        }
        assert_eq!(byte_at_utf16(text, 2), 1);
    }

    #[test]
    fn plain_replacement_handles_a_selected_surrogate_pair() {
        let mut text = "A😀Z".to_owned();
        let mut selection = 1..5;
        let mut marked = None;

        replace_plain_text(
            &mut text,
            &mut selection,
            &mut marked,
            Some(1..3),
            "é",
            usize::MAX,
        );

        assert_eq!(text, "AéZ");
        assert_eq!(selection, 3..3);
        assert_eq!(marked, None);
    }

    #[test]
    fn insertion_stops_at_max_length_without_splitting_a_character() {
        let mut text = "ab".to_owned();
        let mut selection = 2..2;
        let mut marked = None;

        replace_plain_text(&mut text, &mut selection, &mut marked, None, "😀c", 3);
        assert_eq!(text, "ab");

        replace_plain_text(&mut text, &mut selection, &mut marked, None, "cd", 3);
        assert_eq!(text, "abc");
        assert_eq!(selection, 3..3);

        selection = 0..3;
        replace_plain_text(&mut text, &mut selection, &mut marked, None, "wxyz", 3);
        assert_eq!(text, "wxy");
    }

    #[test]
    fn marked_composition_replaces_its_previous_marked_text() {
        let mut text = "Hi ".to_owned();
        let mut selection = 3..3;
        let mut marked = None;

        replace_marked_text(&mut text, &mut selection, &mut marked, None, "k", None);
        assert_eq!(text, "Hi k");
        assert_eq!(marked, Some(3..4));

        replace_marked_text(
            &mut text,
            &mut selection,
            &mut marked,
            None,
            "か",
            Some(1..1),
        );
        assert_eq!(text, "Hi か");
        assert_eq!(marked, Some(3..6));
        assert_eq!(selection, 6..6);

        replace_plain_text(&mut text, &mut selection, &mut marked, None, "", usize::MAX);
        assert_eq!(text, "Hi ");
        assert_eq!(marked, None);
    }

    #[test]
    fn prop_updates_preserve_internal_selection_unless_rn_sets_one() {
        let middle = 1..1;
        assert_eq!(
            reconcile_selection("hello", middle.clone(), None, false),
            middle
        );
        assert_eq!(reconcile_selection("hello", 4..4, Some(1..3), false), 1..3);
        assert_eq!(reconcile_selection("hello", 0..0, None, true), 5..5);
        assert_eq!(reconcile_selection("hi", 4..4, None, false), 2..2);
        assert_eq!(reconcile_selection("日本", 2..4, None, false), 0..3);
    }

    #[test]
    fn a_caret_keeps_its_distance_from_the_end_when_js_replaces_the_text() {
        assert_eq!(selection_after_replace("1234", "1,234", &(4..4)), 5..5);
        assert_eq!(selection_after_replace("ab1cd", "abcd", &(3..3)), 2..2);
        assert_eq!(selection_after_replace("ab", "日本", &(2..2)), 6..6);
        assert_eq!(selection_after_replace("abc", "😀", &(2..2)), 0..0);
        assert_eq!(selection_after_replace("abc", "", &(1..1)), 0..0);
        assert_eq!(selection_after_replace("abc", "é", &(1..3)), 0..2);
    }

    #[test]
    fn stale_props_do_not_replace_text_after_a_newer_native_edit() {
        assert!(!should_apply_text_update(3, 2));
        assert!(should_apply_text_update(3, 3));
        assert!(should_apply_text_update(3, 4));
    }

    #[test]
    fn clear_command_resets_text_selection_and_composition() {
        let mut text = "A😀".to_owned();
        let mut selection = 1..5;
        let mut marked = Some(1..5);
        assert!(clear_text_state(&mut text, &mut selection, &mut marked));
        assert_eq!(text, "");
        assert_eq!(selection, 0..0);
        assert_eq!(marked, None);
        assert!(!clear_text_state(&mut text, &mut selection, &mut marked));
    }

    #[test]
    fn horizontal_scroll_keeps_the_caret_inside_the_viewport() {
        assert_eq!(input_scroll_offset(0.0, 180.0, 100.0), 81.0);
        assert_eq!(input_scroll_offset(81.0, 40.0, 100.0), 40.0);
        assert_eq!(input_scroll_offset(40.0, 90.0, 100.0), 40.0);
    }
}

pub(crate) fn desktop_navigation_event(stroke: &gpui::Keystroke) -> Option<&'static str> {
    let modifiers = stroke.modifiers;
    let no_other = !modifiers.alt && !modifiers.platform && !modifiers.shift;
    let chord_enabled = if cfg!(target_os = "macos") {
        modifiers.platform && !modifiers.alt && !modifiers.control && !modifiers.shift
    } else if modifiers.alt && !modifiers.control && !modifiers.platform && !modifiers.shift {
        true
    } else {
        modifiers.control && no_other
    };
    if !chord_enabled {
        return None;
    }
    let (back, forward) = if cfg!(target_os = "macos") || modifiers.control {
        ("[", "]")
    } else {
        ("left", "right")
    };
    if stroke.key == back {
        Some("hardwareBackPress")
    } else if stroke.key == forward {
        Some("hardwareForwardPress")
    } else {
        None
    }
}

/// What a `TextInput` node holds besides what every node does.
#[derive(Clone, Debug)]
pub(crate) struct TextInputState {
    pub(crate) text: String,
    pub(crate) placeholder: String,
    pub(crate) placeholder_mode: bool,
    pub(crate) text_color: u32,
    pub(crate) selection_color: u32,
    pub(crate) multiline: bool,
    pub(crate) editable: bool,
    pub(crate) placeholder_color: u32,
    pub(crate) caret_hidden: bool,
    pub(crate) select_on_focus: bool,
    pub(crate) submit_behavior: SubmitBehavior,
    pub(crate) max_length: usize,
    pub(crate) context_menu_hidden: bool,
    /// Until when a click selects all, because it is the one that focused the input.
    pub(crate) select_all_until: Option<std::time::Instant>,
    pub(crate) secure_text: bool,
    pub(crate) selection: std::ops::Range<usize>,
    pub(crate) scroll_x: f32,
    pub(crate) scroll_y: f32,
    pub(crate) content_size: (f32, f32),
    pub(crate) selection_anchor: Option<usize>,
    /// The word or line a double or triple click took, and the click count. A
    /// drag grows by the same while the selection still starts or ends at it.
    pub(crate) selection_unit: Option<(std::ops::Range<usize>, usize)>,
    pub(crate) marked: Option<std::ops::Range<usize>>,
    pub(crate) event_count: i32,
    pub(crate) caret_visible: bool,
    /// The text JS set during a composition, applied once that ends.
    pub(crate) held_text: Option<String>,
    /// JS replaced the text since the last frame.
    pub(crate) text_replaced: bool,
    /// The x Up and Down keep while they cross shorter rows.
    pub(crate) goal_x: Option<f32>,
    pub(crate) history: History,
}

impl TextInputState {
    /// What a node that is not a `TextInput` reads.
    pub(crate) const EMPTY: Self = Self {
        text: String::new(),
        placeholder: String::new(),
        placeholder_mode: true,
        text_color: 0xff000000,
        selection_color: 0,
        multiline: false,
        editable: true,
        placeholder_color: 0xff8e8e93,
        caret_hidden: false,
        select_on_focus: false,
        submit_behavior: SubmitBehavior::Default,
        max_length: usize::MAX,
        context_menu_hidden: false,
        select_all_until: None,
        secure_text: false,
        selection: 0..0,
        scroll_x: 0.0,
        scroll_y: 0.0,
        content_size: (0.0, 0.0),
        selection_anchor: None,
        selection_unit: None,
        marked: None,
        event_count: 0,
        caret_visible: false,
        held_text: None,
        text_replaced: false,
        goal_x: None,
        history: History::EMPTY,
    };

    /// Called before the text changes. A password leaves no copies behind.
    fn record_edit(&mut self, kind: EditKind) {
        if !self.secure_text {
            self.history.record(&self.text, &self.selection, kind);
        }
    }

    /// `text`, a part of the input's text, as it is drawn: a secure input shows
    /// a bullet for each character and keeps the line breaks.
    pub(crate) fn shown<'a>(&self, text: &'a str) -> Cow<'a, str> {
        if self.secure_text {
            Cow::Owned(text.chars().map(secure_char).collect())
        } else {
            Cow::Borrowed(text)
        }
    }

    pub(crate) fn shown_text(&self) -> Cow<'_, str> {
        self.shown(&self.text)
    }

    /// The byte offset in `shown_text` of a byte offset in the text.
    pub(crate) fn shown_offset(&self, offset: usize) -> usize {
        self.shown(&self.text[..offset]).len()
    }

    /// The byte offset in `text` of a byte offset in `shown(text)`.
    fn offset_in_text(&self, text: &str, shown_offset: usize) -> usize {
        if !self.secure_text {
            return shown_offset;
        }
        let mut shown = 0;
        for (byte, ch) in text.char_indices() {
            if shown >= shown_offset {
                return byte;
            }
            shown += secure_char(ch).len_utf8();
        }
        text.len()
    }

    fn replace_text(&mut self, text: String) {
        self.selection = selection_after_replace(&self.text, &text, &self.selection);
        self.selection_anchor = None;
        self.marked = None;
        self.text = text;
        self.text_replaced = true;
    }

    /// Keeps the text composed so far and forgets that it was being composed.
    pub(crate) fn end_composition(&mut self) {
        if let Some(marked) = self.marked.take() {
            let composed = self.text[marked.clone()].to_owned();
            let kept = fit_insert(&self.text, &marked, &composed, self.max_length).len();
            self.text.replace_range(marked.start + kept..marked.end, "");
            self.selection = reconcile_selection(&self.text, self.selection.clone(), None, false);
        }
        if let Some(text) = self.held_text.take() {
            self.replace_text(text);
        }
    }
}

const BULLET: char = '\u{2022}';

fn secure_char(ch: char) -> char {
    if ch == '\n' {
        ch
    } else {
        BULLET
    }
}

/// `core-private:` this reads and writes `RNNodeView`'s input fields directly.
/// What Enter does, from `submitBehavior`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(crate) enum SubmitBehavior {
    /// Not set by JS: a single-line input submits, a multiline one adds a line.
    #[default]
    Default,
    Submit,
    BlurAndSubmit,
    Newline,
}

impl SubmitBehavior {
    pub(crate) fn parse(name: &str) -> Self {
        match name {
            "submit" => Self::Submit,
            "blurAndSubmit" => Self::BlurAndSubmit,
            "newline" => Self::Newline,
            _ => Self::Default,
        }
    }

    /// Whether Enter inserts a newline for an input that is `multiline`.
    pub(crate) fn inserts_newline(self, multiline: bool) -> bool {
        match self {
            Self::Newline => multiline,
            Self::Submit | Self::BlurAndSubmit => false,
            Self::Default => multiline,
        }
    }

    /// Whether Enter blurs the input once it has submitted: a single-line
    /// input does unless `submitBehavior` is `submit`.
    pub(crate) fn blurs(self, multiline: bool) -> bool {
        match self {
            Self::BlurAndSubmit => true,
            Self::Default => !multiline,
            Self::Submit | Self::Newline => false,
        }
    }
}

/// The placeholder's colour: the one the app asked for, or the platform grey.
pub(crate) fn placeholder_color(requested: u32) -> u32 {
    if requested == 0 {
        0xff8e8e93
    } else {
        requested
    }
}

pub(crate) fn apply_update(this: &mut RNNodeView, op: &rn_gpui_sys::ffi::MountOp) {
    let next = TextInputProps::from_json(&op.extension_props_json);
    if should_apply_text_update(this.input().event_count, next.event_count) {
        let input = this.input_mut();
        input.held_text = None;
        if next.text != input.text {
            // The input method would insert the whole composition again after a
            // text that already holds a part of it.
            if input.marked.is_some() && !next.text.is_empty() {
                input.held_text = Some(next.text);
            } else {
                input.replace_text(next.text);
            }
        }
    }
    this.input_mut().placeholder = next.placeholder;
    this.input_mut().selection_color = next.selection_color;
    this.input_mut().multiline = next.multiline;
    this.input_mut().editable = next.editable;
    this.input_mut().secure_text = next.secure;
    this.input_mut().placeholder_color = placeholder_color(next.placeholder_color);
    this.input_mut().caret_hidden = next.caret_hidden;
    this.input_mut().select_on_focus = next.select_on_focus;
    this.input_mut().submit_behavior = next.submit_behavior;
    this.input_mut().max_length = next.max_length;
    this.input_mut().context_menu_hidden = next.context_menu_hidden;
    this.input_mut().selection = reconcile_selection(
        &this.input().text,
        this.input().selection.clone(),
        next.selection,
        false,
    );
}

/// `core-private:` the node stores these as its own fields, so the module both
pub(crate) struct TextInputProps {
    pub text: String,
    pub placeholder: String,
    pub selection_color: u32,
    pub multiline: bool,
    pub editable: bool,
    pub secure: bool,
    pub placeholder_color: u32,
    pub caret_hidden: bool,
    pub select_on_focus: bool,
    pub submit_behavior: SubmitBehavior,
    pub max_length: usize,
    pub context_menu_hidden: bool,
    pub event_count: i32,
    pub selection: Option<Range<usize>>,
}

impl TextInputProps {
    pub(crate) fn from_json(json: &str) -> Self {
        let value: serde_json::Value =
            serde_json::from_str(json).unwrap_or(serde_json::Value::Null);
        let string = |key: &str| {
            value
                .get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let flag = |key: &str, default: bool| {
            value
                .get(key)
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(default)
        };
        let number = |key: &str| {
            value
                .get(key)
                .and_then(serde_json::Value::as_i64)
                .unwrap_or_default()
        };
        let selection = flag("selectionSet", false).then(|| {
            number("selectionStart").max(0) as usize..number("selectionEnd").max(0) as usize
        });
        Self {
            text: string("text"),
            placeholder: string("placeholder"),
            selection_color: number("selectionColor") as u32,
            multiline: flag("multiline", false),
            editable: flag("editable", true),
            secure: flag("secure", false),
            placeholder_color: number("placeholderTextColor") as u32,
            caret_hidden: flag("caretHidden", false),
            select_on_focus: flag("selectTextOnFocus", false),
            submit_behavior: SubmitBehavior::parse(
                value
                    .get("submitBehavior")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default(),
            ),
            max_length: value
                .get("maxLength")
                .and_then(serde_json::Value::as_u64)
                .map_or(usize::MAX, |length| length as usize),
            context_menu_hidden: flag("contextMenuHidden", false),
            event_count: number("eventCount") as i32,
            selection,
        }
    }
}

#[cfg(test)]
mod submit_behavior_tests {
    use super::SubmitBehavior;

    #[test]
    fn enter_follows_the_submit_behavior_and_the_input_kind() {
        assert!(SubmitBehavior::Default.inserts_newline(true));
        assert!(!SubmitBehavior::Default.inserts_newline(false));
        assert!(!SubmitBehavior::Submit.inserts_newline(true));
        assert!(!SubmitBehavior::BlurAndSubmit.inserts_newline(true));
        assert!(SubmitBehavior::Newline.inserts_newline(true));
        assert!(!SubmitBehavior::Newline.inserts_newline(false));
        assert!(SubmitBehavior::BlurAndSubmit.blurs(true));
        assert!(SubmitBehavior::Default.blurs(false));
        assert!(!SubmitBehavior::Default.blurs(true));
        assert!(!SubmitBehavior::Submit.blurs(false));
    }

    #[test]
    fn names_from_the_props_parse() {
        assert_eq!(SubmitBehavior::parse("submit"), SubmitBehavior::Submit);
        assert_eq!(
            SubmitBehavior::parse("blurAndSubmit"),
            SubmitBehavior::BlurAndSubmit
        );
        assert_eq!(SubmitBehavior::parse("newline"), SubmitBehavior::Newline);
        assert_eq!(SubmitBehavior::parse("default"), SubmitBehavior::Default);
    }
}
