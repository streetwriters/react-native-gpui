# Loom pin

The [Loom](https://github.com/streetwriters/Loom) renderer is not on npm, so we pin it by commit, as gpui-fast is, and bump it on purpose. `loom-pin.json` is what the build reads; this file says what it names.

## Pinned

- Repository: https://github.com/streetwriters/Loom
- Branch: `main`
- Commit: `a25593b35ec19ac9456200374609fc2fff00a5d9`, `packages/react-native-loom` 0.89.0-rc.4, for React Native 0.89.1
- Archive: `https://codeload.github.com/streetwriters/Loom/tar.gz/<commit>`, SHA-256 `f6b7d2f01008a6661ad1a5bb9fc2fb599ac9942ba0b1c37c4d1252e8d630b35a`

## How it is used

`internal/renderer.js` downloads the archive into the native-dependency cache (`native-deps/loom`), checks the digest, and runs the package's own `bin/loom.js materialize` against the app's `react-native`. The result, in the app's `node_modules/.loom`, is what Metro, autolink, the codegen and the C++ build read when `desktop/desktop.json` selects `"renderer": "loom"`.

## Moving the pin

1. Change `commit`, `version` and `archiveUrl` in `loom-pin.json`, and put the SHA-256 of the archive in `sha256`.
2. Run `npm run check:loom-overrides` in `packages/core`. It fails for every Loom variant in `ReactCommonOverrides.loom` whose source file changed; carry the change over and update `loomBaseHash` in `overrides.json`.
3. Update this file.
