---
id: text-style-props
title: Text Style Props
---

All upstream props work as documented in the [React Native Text Style Props reference](https://reactnative.dev/docs/0.87/text-style-props). This page lists only what desktop adds or changes.

## Desktop props

None. This page has no props of its own on desktop.

## Differences

- `fontFamily` accepts the generic families `system-ui`, `ui-sans-serif`, `ui-serif` and `ui-monospace`, and families loaded with [Fonts](https://github.com/streetwriters/react-native-gpui-modules/blob/main/modules/fonts/docs/fonts.md).
- `fontFamily` also accepts a list, as in CSS: `"Brand Sans", "Yu Gothic", sans-serif`. The first installed family draws the text, and the others, in order, the characters it does not have. Use it to choose the Chinese, Japanese or Korean font that goes with a Latin one. On Windows the other families must be installed on the system: fonts shipped with the app work only as the first.
- `fontVariationSettings` does not exist in React Native 0.87 and is not supported.
