---
id: debugging-release-builds
title: Debugging Release Builds
---

## The log file

A release build writes warnings and errors to a file: JavaScript errors with their stack, `console.warn` and `console.error`, Rust panics with a backtrace, and C++ exceptions nothing caught.

| Platform | File                                                               |
| -------- | ------------------------------------------------------------------ |
| macOS    | `~/Library/Application Support/rn-gpui/logs/<app id>.log`          |
| Windows  | `%APPDATA%\rn-gpui\logs\<app id>.log`                              |
| Linux    | `~/.config/rn-gpui/logs/<app id>.log` (or under `XDG_CONFIG_HOME`) |

At 2 MB it becomes `<app id>.previous.log` and a new one starts. `RN_GPUI_LOG_FILE` names another file, and turns the log on in a debug build.

After an error React Native calls fatal, a release build asks whether to restart the app. To handle these errors yourself, install a handler with `ErrorUtils.setGlobalHandler()` and do not call the previous one.

An installed app runs only the code it was installed with: it ignores `RN_GPUI_BUNDLE`, `RN_GPUI_ASSETS_DIR`, `RN_GPUI_DEV_MODE` and `RN_GPUI_NODE_ADDON_PATH`, which point a development build at other code.

An app that cannot start, because its bundle is missing or its window cannot be opened, shows a system message with the reason.

## Symbolicating a stack trace

If a React Native app throws an unhandled exception in a release build, the output may be obfuscated and hard to read. A release build ships the JavaScript minified, and compiled to bytecode by the engine.

```shell
Error: Failed, js engine: hermes, stack:
p@1:132161
p@1:132084
f@1:131854
anonymous@1:131119
```

In the above stack trace, entries like `p@1:132161` are minified function names and bytecode offsets. To debug these calls, we want to translate these into file, line, and function name, e.g. `AwesomeProject/App.tsx:54:initializeMap`. This is known as **symbolication.**

You can symbolicate minified function names and bytecode like the above by passing the stack trace and a generated source map to [`metro-symbolicate`](https://www.npmjs.com/package/metro-symbolicate).

### The source map

`package-desktop` writes `index.bundle.map` next to the packages, for the exact bundle they contain. It is not part of the app. Keep it for every release: the map of another build gives wrong answers. `run-desktop --release` writes one to `desktop/build/index.bundle.map`.

An engine whose compiler writes no source map gets none; see [JavaScript engines](js-engines).

### Using `metro-symbolicate`

With source maps being generated, we can now translate our stack traces.

```shell
# Print usage instructions
npx metro-symbolicate

# From a file containing the stack trace
npx metro-symbolicate desktop/build/dist/index.bundle.map < stacktrace.txt
```

### Notes on source maps

- Make sure that the source map you use corresponds to the exact commit of the crashing app. Small changes in source code can cause large differences in offsets.
- If `metro-symbolicate` exits immediately with success, make sure the input comes from a pipe or redirection and not from a terminal.
