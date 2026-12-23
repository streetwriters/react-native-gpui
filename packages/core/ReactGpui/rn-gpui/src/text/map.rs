//! Where the characters of a shaped paragraph are painted, for a caret, a
//! selection and clicks.

use std::ops::Range;
use std::sync::Arc;

use gpui::TextAlign;
use rn_gpui_sys::ffi::ParagraphFlat;

use super::{ShapedParagraph, TEXT_SERVICE};

/// One painted row. Offsets are bytes in the whole text, `start` excluded from
/// `x`: a character sits at `left` plus its position in the line less `from_x`.
struct Row {
    line: usize,
    /// Where the row's line starts in the text.
    line_start: usize,
    range: Range<usize>,
    /// Whether the row ends its line, rather than wrapping onto the next row.
    ends_line: bool,
    from_x: f32,
    left: f32,
    width: f32,
    top: f32,
    height: f32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct TextRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

pub(crate) struct TextMap {
    shaped: Arc<ShapedParagraph>,
    rows: Vec<Row>,
}

impl TextMap {
    /// The paragraph wrapped at `width` and aligned in it. `None` before the
    /// app has a text system.
    pub(crate) fn new(paragraph: &ParagraphFlat, width: f32) -> Option<Self> {
        let shaped = TEXT_SERVICE.get()?.shape(paragraph, width);
        let mut rows = Vec::with_capacity(shaped.visual_lines);
        let mut top = 0.0;
        let mut line_start = 0;
        for (index, (line, height)) in shaped.lines.iter().zip(&shaped.line_heights).enumerate() {
            let layout = &line.unwrapped_layout;
            let mut from = (0, 0.0);
            let ends = line
                .wrap_boundaries
                .iter()
                .map(|boundary| {
                    let glyph = &layout.runs[boundary.run_ix].glyphs[boundary.glyph_ix];
                    (glyph.index, f32::from(glyph.position.x))
                })
                .chain([(line.len(), f32::from(layout.width))]);
            for (row, end) in ends.enumerate() {
                let row_width = end.1 - from.1;
                rows.push(Row {
                    line: index,
                    line_start,
                    range: line_start + from.0..line_start + end.0,
                    ends_line: row == line.wrap_boundaries.len(),
                    from_x: from.1,
                    left: match shaped.text_align {
                        TextAlign::Left => 0.0,
                        TextAlign::Center => (width - row_width) / 2.0,
                        TextAlign::Right => width - row_width,
                    },
                    width: row_width,
                    top,
                    height: *height,
                });
                from = end;
                top += height;
            }
            line_start += line.len() + 1;
        }
        (!rows.is_empty()).then_some(Self { shaped, rows })
    }

    pub(crate) fn height(&self) -> f32 {
        self.rows.last().map_or(0.0, |row| row.top + row.height)
    }

    /// The width of the widest row.
    pub(crate) fn width(&self) -> f32 {
        self.rows.iter().map(|row| row.width).fold(0.0, f32::max)
    }

    fn row_of(&self, index: usize) -> usize {
        self.rows
            .partition_point(|row| row.range.start <= index)
            .saturating_sub(1)
    }

    fn x_in_row(&self, row: &Row, index: usize) -> f32 {
        let index = index.clamp(row.range.start, row.range.end);
        let layout = &self.shaped.lines[row.line].unwrapped_layout;
        let x = f32::from(layout.x_for_index(index - row.line_start));
        row.left + (x - row.from_x).clamp(0.0, row.width.max(0.0))
    }

    /// The caret in front of the character at `index`, with no width.
    pub(crate) fn caret(&self, index: usize) -> TextRect {
        let row = &self.rows[self.row_of(index)];
        TextRect {
            x: self.x_in_row(row, index),
            y: row.top,
            width: 0.0,
            height: row.height,
        }
    }

    /// The last offset whose caret is still in the row.
    fn last_in_row(&self, row: &Row) -> usize {
        if row.ends_line {
            return row.range.end;
        }
        let text = &self.shaped.lines[row.line].text;
        let row_text = &text[row.range.start - row.line_start..row.range.end - row.line_start];
        row.range.start + crate::text::previous_grapheme(row_text, row_text.len())
    }

    fn closest_in_row(&self, row: &Row, x: f32) -> usize {
        let x = x - row.left + row.from_x;
        let layout = &self.shaped.lines[row.line].unwrapped_layout;
        layout
            .runs
            .iter()
            .flat_map(|run| &run.glyphs)
            .map(|glyph| (glyph.index, f32::from(glyph.position.x)))
            .chain([(layout.len, f32::from(layout.width))])
            .map(|(index, at)| (row.line_start + index, (at - x).abs()))
            .filter(|(index, _)| (row.range.start..=self.last_in_row(row)).contains(index))
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map_or(row.range.start, |(index, _)| index)
    }

    /// The character painted at a point, none beside or below the text.
    pub(crate) fn character_at(&self, x: f32, y: f32) -> Option<usize> {
        let row = self
            .rows
            .iter()
            .find(|row| (row.top..row.top + row.height).contains(&y))?;
        let x = x - row.left;
        if !(0.0..row.width).contains(&x) {
            return None;
        }
        self.shaped.lines[row.line]
            .unwrapped_layout
            .runs
            .iter()
            .flat_map(|run| &run.glyphs)
            .filter(|glyph| f32::from(glyph.position.x) <= x + row.from_x)
            .map(|glyph| row.line_start + glyph.index)
            .filter(|index| row.range.contains(index))
            .last()
    }

    /// The offset closest to a point.
    pub(crate) fn index_at(&self, x: f32, y: f32) -> usize {
        let row = self
            .rows
            .partition_point(|row| row.top + row.height <= y)
            .min(self.rows.len() - 1);
        self.closest_in_row(&self.rows[row], x)
    }

    /// The offset at `x`, `by` rows below the row of `index`: the start of the
    /// text above the first row, its end below the last.
    pub(crate) fn index_rows_away(&self, index: usize, by: isize, x: f32) -> usize {
        let row = self.row_of(index) as isize + by;
        if row < 0 {
            return 0;
        }
        match self.rows.get(row as usize) {
            Some(row) => self.closest_in_row(row, x),
            None => self.rows.last().map_or(0, |row| row.range.end),
        }
    }

    /// The first and last offsets of the row `index` is in.
    pub(crate) fn row_range(&self, index: usize) -> Range<usize> {
        let row = &self.rows[self.row_of(index)];
        row.range.start..self.last_in_row(row)
    }

    /// The rectangles `range` covers, one per row. A row whose line break is in
    /// the range reaches to `line_break_x`.
    pub(crate) fn range_rects(&self, range: Range<usize>, line_break_x: f32) -> Vec<TextRect> {
        self.rows
            .iter()
            .filter_map(|row| {
                let start = range.start.max(row.range.start);
                let end = range.end.min(row.range.end);
                let breaks = row.ends_line && start <= end && range.end > row.range.end;
                if start >= end && !breaks {
                    return None;
                }
                let x = self.x_in_row(row, start);
                let right = if end == row.range.end {
                    row.left + row.width
                } else {
                    self.x_in_row(row, end)
                };
                let right = if breaks {
                    right.max(line_break_x)
                } else {
                    right
                };
                Some(TextRect {
                    x,
                    y: row.top,
                    width: (right - x).max(1.0),
                    height: row.height,
                })
            })
            .collect()
    }
}
