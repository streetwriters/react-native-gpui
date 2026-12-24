// What the Loom renderer takes from the platform outside its mount batches: the
// interaction states styles key on, light or dark and reduced motion, the safe
// area, the views' scroll, pan, gesture and pointer positions, and the frames
// its springs and transitions run in. A Fabric build has the functions and does
// nothing in them.
#pragma once

#include <cstdint>
#include "rust/cxx.h"

namespace rngpui {

/// Connects Loom's hooks. Before the first host exists, on the main thread.
void installLoomPlatform();
/// One display frame, on the thread Loom calls its UI thread.
void loomPlatformFrame();
void loomReduceMotionChanged(bool reduceMotion);
/// The app's first surface starts, before React renders into it.
void loomSurfaceStarting(float width, float height, float fontScale);

/// `settings` are `name=value` pairs separated by commas. The rest is what a
/// first-screen snapshot is stored under. Before the script loads.
void rn_gpui_loom_configure(
    rust::Str settings,
    rust::Str snapshotDirectory,
    rust::Str appId,
    rust::Str bundleStamp,
    rust::Str locale);

/// Whether any view produces a source of `kind`: 2 pan, 3 gesture, 4 pointer.
bool rn_gpui_loom_any_source(uint32_t kind);
bool rn_gpui_loom_has_source(int32_t tag, uint32_t kind);

/// `kind` is a `LoomStateKind`.
void rn_gpui_loom_state(int32_t tag, uint32_t kind, bool on);
void rn_gpui_loom_scrolled(int32_t tag, float x, float y);
void rn_gpui_loom_panned(
    int32_t tag,
    float x,
    float y,
    bool active,
    float velocityX,
    float velocityY);
void rn_gpui_loom_gestured(
    int32_t tag,
    float scale,
    float focalX,
    float focalY,
    bool pressed,
    int32_t fingers);
void rn_gpui_loom_pointed(int32_t tag, float x, float y, bool inside);

} // namespace rngpui
