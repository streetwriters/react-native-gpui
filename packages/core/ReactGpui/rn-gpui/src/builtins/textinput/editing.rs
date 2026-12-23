//! Moving and editing by character, word and line, and the undo history.

use std::ops::Range;
use std::time::{Duration, Instant};

use crate::text::{next_grapheme, previous_grapheme, word_segments};

fn is_word(segment: &str) -> bool {
    segment.chars().any(char::is_alphanumeric)
}

/// Where the caret goes one word back: the start of the word before it.
pub(crate) fn previous_word(text: &str, index: usize) -> usize {
    word_segments(&text[..index])
        .into_iter()
        .rev()
        .find(|range| is_word(&text[range.clone()]))
        .map_or(0, |range| range.start)
}

/// Where the caret goes one word on: the start of the next word on Windows, the
/// end of the word elsewhere, as each platform's own fields do.
pub(crate) fn next_word(text: &str, index: usize, to_start: bool) -> usize {
    let mut words = word_segments(&text[index..])
        .into_iter()
        .filter(|range| is_word(&text[index + range.start..index + range.end]));
    let found = if to_start {
        words.find(|range| range.start > 0).map(|range| range.start)
    } else {
        words.next().map(|range| range.end)
    };
    found.map_or(text.len(), |offset| index + offset)
}

/// `range`, or for a caret the character before it. Backspace takes a whole
/// character as the user sees it, such as a flag or an emoji with a skin tone.
pub(crate) fn backspace_range(text: &str, range: Range<usize>) -> Range<usize> {
    if range.is_empty() {
        previous_grapheme(text, range.start)..range.end
    } else {
        range
    }
}

pub(crate) fn delete_range(text: &str, range: Range<usize>) -> Range<usize> {
    if range.is_empty() {
        range.start..next_grapheme(text, range.end)
    } else {
        range
    }
}

/// Pasted text as the input takes it: `\n` line breaks only, and none in a
/// single-line input.
pub(crate) fn sanitized(text: &str, multiline: bool) -> String {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    if multiline {
        text
    } else {
        text.trim_end_matches('\n').replace('\n', " ")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EditKind {
    /// Typing and deleting go on as one step until a pause or a caret move.
    Type,
    Delete,
    /// Its own step: a paste, a cut, a line break.
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Snapshot {
    text: String,
    selection: Range<usize>,
}

const MAX_STEPS: usize = 200;
const MAX_BYTES: usize = 4 << 20;
const PAUSE: Duration = Duration::from_millis(1500);

/// The texts Undo and Redo go back to.
#[derive(Clone, Debug, Default)]
pub(crate) struct History {
    undo: Vec<Snapshot>,
    redo: Vec<Snapshot>,
    /// The kind of the last edit, when it was and the caret it left.
    last: Option<(EditKind, Instant, usize)>,
}

impl History {
    pub(crate) const EMPTY: Self = Self {
        undo: Vec::new(),
        redo: Vec::new(),
        last: None,
    };

    /// Called with the text before an edit.
    pub(crate) fn record(&mut self, text: &str, selection: &Range<usize>, kind: EditKind) {
        let goes_on = kind != EditKind::Other
            && selection.is_empty()
            && self.last.is_some_and(|(last, at, caret)| {
                last == kind && caret == selection.end && at.elapsed() < PAUSE
            });
        self.redo.clear();
        if goes_on {
            return;
        }
        self.undo.push(Snapshot {
            text: text.to_owned(),
            selection: selection.clone(),
        });
        let mut bytes: usize = self.undo.iter().map(|step| step.text.len()).sum();
        while self.undo.len() > MAX_STEPS || (bytes > MAX_BYTES && self.undo.len() > 1) {
            bytes -= self.undo.remove(0).text.len();
        }
    }

    /// Called with the caret an edit left.
    pub(crate) fn recorded(&mut self, kind: EditKind, caret: usize) {
        self.last = Some((kind, Instant::now(), caret));
    }

    /// Swaps `text` and `selection` for the previous or, with `redo`, the next
    /// step. Returns whether there was one.
    pub(crate) fn step(
        &mut self,
        text: &mut String,
        selection: &mut Range<usize>,
        redo: bool,
    ) -> bool {
        let (from, to) = if redo {
            (&mut self.redo, &mut self.undo)
        } else {
            (&mut self.undo, &mut self.redo)
        };
        // JavaScript can have set the text a step would go back to.
        let next = loop {
            match from.pop() {
                Some(step) if step.text == *text => continue,
                step => break step,
            }
        };
        let Some(next) = next else {
            return false;
        };
        to.push(Snapshot {
            text: std::mem::replace(text, next.text),
            selection: std::mem::replace(selection, next.selection),
        });
        self.last = None;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_character_is_what_the_user_sees() {
        for character in ["❤️", "🇵🇰", "1️⃣", "👩‍👩‍👧", "é", "한"] {
            let text = format!("a{character}b");
            let end = 1 + character.len();
            assert_eq!(backspace_range(&text, end..end), 1..end, "{character}");
            assert_eq!(delete_range(&text, 1..1), 1..end, "{character}");
        }
        assert_eq!(backspace_range("ab", 0..0), 0..0);
        assert_eq!(delete_range("ab", 2..2), 2..2);
        assert_eq!(backspace_range("abc", 1..2), 1..2);
    }

    #[test]
    fn words_move_as_the_platform_does() {
        let text = "one, two  three";
        assert_eq!(previous_word(text, 15), 10);
        assert_eq!(previous_word(text, 10), 5);
        assert_eq!(previous_word(text, 1), 0);
        assert_eq!(next_word(text, 0, true), 5);
        assert_eq!(next_word(text, 5, true), 10);
        assert_eq!(next_word(text, 0, false), 3);
        assert_eq!(next_word(text, 3, false), 8);
        assert_eq!(next_word(text, 10, true), 15);
    }

    #[test]
    fn a_single_line_input_takes_no_line_breaks() {
        assert_eq!(sanitized("a\r\nb\rc\n", false), "a b c");
        assert_eq!(sanitized("a\r\nb\rc\n", true), "a\nb\nc\n");
    }

    #[test]
    fn typing_undoes_as_one_step_and_a_paste_as_another() {
        let mut history = History::EMPTY;
        let mut text = String::new();
        let mut selection = 0..0;
        for (inserted, kind) in [
            ("a", EditKind::Type),
            ("b", EditKind::Type),
            ("XYZ", EditKind::Other),
        ] {
            history.record(&text, &selection, kind);
            text.push_str(inserted);
            selection = text.len()..text.len();
            history.recorded(kind, text.len());
        }
        assert!(history.step(&mut text, &mut selection, false));
        assert_eq!((text.as_str(), selection.clone()), ("ab", 2..2));
        assert!(history.step(&mut text, &mut selection, false));
        assert_eq!(text, "");
        assert!(!history.step(&mut text, &mut selection, false));
        assert!(history.step(&mut text, &mut selection, true));
        assert_eq!(text, "ab");
        history.record(&text, &selection, EditKind::Type);
        assert!(!history.step(&mut text.clone(), &mut selection, true));
    }
}
