---
id: text
title: Text
---

Upstream props work as documented in the [React Native Text reference](https://reactnative.dev/docs/0.87/text), except those under [Not supported yet](#not-supported-yet). This page lists only what desktop adds or changes.

## Desktop props

| Name                    | Type     | Behaviour                                                           |
| ----------------------- | -------- | ------------------------------------------------------------------- |
| `accessibilityLanguage` | `string` | The language of the text for assistive technology, as a BCP 47 tag. |

## Differences

- The generic families `system-ui`, `ui-sans-serif`, `ui-serif` and `ui-monospace` resolve to the system fonts. See [Fonts](https://github.com/streetwriters/react-native-gpui-modules/blob/main/modules/fonts/docs/fonts.md) to load your own.
- Selection works with the mouse and the keyboard shortcuts of each platform when `selectable` is set. A double click takes a word and a triple click a line, dragging after either selects whole words or lines, and Shift with a click extends the selection.

## Not supported yet

- **Sizes within one text.** A nested `Text` keeps its colour, weight, family and decoration, but is drawn at the `fontSize` of the first piece of text, and the first `lineHeight` applies to every line. Put pieces of different sizes in separate `Text` components.
- **`letterSpacing`** has no effect.
- **Views and images inside a `Text`** are not shown.
- **`textDecorationStyle`** draws `solid` and `wavy`; `double`, `dotted` and `dashed` are drawn solid.
