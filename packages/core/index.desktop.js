// Keep the GPUI entry aligned with React Native's public JavaScript surface.
//
// The desktop-shell wrapper component is installed here: the host
// passes each window's surface `windowId` as `initialProps`, and the wrapper
// turns it into the `DesktopWindowContext` that `DesktopWindow.current()` reads.
// Doing it on the platform entry guarantees it happens before the app's own
// `AppRegistry.registerComponent` runs.
const {
  installDesktopWindowContext,
} = require('./src-gpui/src/private/desktop/windowContext');

installDesktopWindowContext();

// The host cannot tell a timeout of 0 from a requested frame, and would keep it
// until the next one. 1 ms is what 0 means in Node.
const nativeSetTimeout = global.setTimeout;
global.setTimeout = (callback, delay, ...args) =>
  nativeSetTimeout(callback, delay >= 1 ? delay : 1, ...args);

module.exports = require('react-native');
