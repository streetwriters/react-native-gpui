# Loom pin

The [Loom](https://github.com/ammarahm-ed/Loom) renderer is not on npm, so we pin it by commit, as gpui-fast is, and bump it on purpose. `loom-pin.json` is what the build reads; this file says what it names.

## Pinned

- Repository: https://github.com/ammarahm-ed/Loom
- Branch: `main`
- Commit: `93454db11dcf2d86270fa19371c2f20ca0c9a14c`, `packages/react-native-loom` 0.89.0-rc.4, for React Native 0.89.1
- Archive: `https://codeload.github.com/ammarahm-ed/Loom/tar.gz/<commit>`, SHA-256 `bb9c32276b01f16905e93a69ad54e4a1bc3de4219992c3c768bfd66ac1909f3a`

## How it is used

`internal/renderer.js` downloads the archive into the native-dependency cache (`native-deps/loom`), checks the digest, and runs the package's own `bin/loom.js materialize` against the app's `react-native`. The result, under `native-deps/loom/trees`, is what Metro, autolink, the codegen and the C++ build read when `desktop/desktop.json` selects `"renderer": "loom"`.

## Moving the pin

1. Change `commit`, `version` and `archiveUrl` in `loom-pin.json`, and put the SHA-256 of the archive in `sha256`.
2. Run `npm run check:loom-overrides` in `packages/core`. It fails for every Loom variant in `ReactCommonOverrides.loom` whose source file changed; carry the change over and update `loomBaseHash` in `overrides.json`.
3. Update this file.
