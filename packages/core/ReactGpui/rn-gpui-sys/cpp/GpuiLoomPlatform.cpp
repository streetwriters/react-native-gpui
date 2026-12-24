#include "GpuiLoomPlatform.h"

#if LOOM_RENDERER

#include "GpuiModules.h"

#include <glog/logging.h>
#include <react/renderer/loom/core/LoomInteraction.h>
#include <react/renderer/loom/core/LoomObserverSignals.h>
#include <react/renderer/loom/core/LoomSnapshot.h>
#include <react/renderer/loom/core/LoomSources.h>
#include <react/renderer/loom/core/LoomStyleMath.h>
#include <react/renderer/runtimescheduler/LoomFrameMonitor.h>
#include <react/renderer/runtimescheduler/LoomSettings.h>

#include <array>
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <mutex>
#include <string>
#include <string_view>
#include <unordered_set>

extern "C" bool rn_gpui_get_reduce_motion();

namespace rngpui {

using namespace facebook::react;

namespace {

constexpr auto kSpringFrames = "loom-springs";
constexpr auto kDisplayLinkFrames = "loom-display-link";
constexpr uint32_t kFirstTouchKind = LoomSources::Pan;
constexpr uint32_t kTouchKinds = 3;

/// The views that produce one kind of source. The count is read on every
/// pointer move, the tags only when it is not zero.
struct TouchSources {
  std::atomic<size_t> count{0};
  std::mutex mutex;
  std::unordered_set<int32_t> tags;
};

TouchSources* touchSources(uint32_t kind) {
  static std::array<TouchSources, kTouchKinds> sources;
  const auto index = kind - kFirstTouchKind;
  return index < kTouchKinds ? &sources[index] : nullptr;
}

double seconds() {
  return std::chrono::duration<double>(
             std::chrono::steady_clock::now().time_since_epoch())
      .count();
}

/// The frames of `LoomSources::stepSprings`. A spring may start on any thread
/// while a frame finds that none is left, so both decide under the lock.
struct SpringFrames {
  std::mutex mutex;
  bool started{false};
  bool running{false};
  double last{0};

  void start() {
    std::lock_guard<std::mutex> lock(mutex);
    started = true;
    if (!running) {
      running = true;
      last = 0;
      requestFrames(kSpringFrames, true);
    }
  }

  void frame(double now) {
    double elapsed = 1.0 / 60;
    {
      std::lock_guard<std::mutex> lock(mutex);
      if (!running) {
        return;
      }
      started = false;
      if (last != 0) {
        elapsed = now - last;
      }
      last = now;
    }
    const bool moving = LoomSources::shared().stepSprings(elapsed);
    std::lock_guard<std::mutex> lock(mutex);
    if (!moving && !started) {
      running = false;
      requestFrames(kSpringFrames, false);
    }
  }
};

SpringFrames& springFrames() {
  static SpringFrames frames;
  return frames;
}

std::atomic<bool> displayLinkRunning{false};
std::atomic<bool> reduceMotionNow{false};

void sendMedia(const std::string& scheme) {
  LoomMediaState state;
  state.colorScheme = scheme == "dark" ? 2 : 1;
  state.reduceMotion = reduceMotionNow.load(std::memory_order_relaxed);
  loom_interaction::setMedia(state);
}

struct SnapshotIdentity {
  std::mutex mutex;
  std::string appId;
  std::string bundleStamp;
  std::string locale;
};

SnapshotIdentity& snapshotIdentity() {
  static SnapshotIdentity identity;
  return identity;
}

const char* osName() {
#if defined(__APPLE__)
  return "macos";
#elif defined(_WIN32)
  return "windows";
#else
  return "linux";
#endif
}

} // namespace

void installLoomPlatform() {
  static std::once_flag once;
  std::call_once(once, [] {
    LoomFramePhase::markUIThread();
    LoomDisplayLink::setDriver([](bool run) {
      displayLinkRunning.store(run, std::memory_order_release);
      requestFrames(kDisplayLinkFrames, run);
    });
    LoomSources::setSpringDriver([] { springFrames().start(); });
    for (const auto kind :
         {LoomSources::Pan, LoomSources::Gesture, LoomSources::Pointer}) {
      LoomSources::KindHooks hooks;
      hooks.attach = [kind](Tag tag, uint32_t) {
        auto* sources = touchSources(kind);
        std::lock_guard<std::mutex> lock(sources->mutex);
        sources->tags.insert(tag);
        sources->count.store(sources->tags.size(), std::memory_order_release);
      };
      hooks.detach = [kind](Tag tag, uint32_t) {
        auto* sources = touchSources(kind);
        std::lock_guard<std::mutex> lock(sources->mutex);
        sources->tags.erase(tag);
        sources->count.store(sources->tags.size(), std::memory_order_release);
      };
      LoomSources::shared().addKindHooks(kind, std::move(hooks));
    }
    registerColorSchemeObserver(sendMedia);
    registerWindowInsetsObserver(
        [](float top, float right, float bottom, float left) {
          loom_interaction::setSafeArea(top, right, bottom, left);
        });
    reduceMotionNow.store(rn_gpui_get_reduce_motion());
  });
  sendMedia(currentColorScheme());
  float top = 0;
  float right = 0;
  float bottom = 0;
  float left = 0;
  currentWindowInsets(top, right, bottom, left);
  loom_interaction::setSafeArea(top, right, bottom, left);
}

void loomPlatformFrame() {
  const double now = seconds();
  springFrames().frame(now);
  if (displayLinkRunning.load(std::memory_order_acquire)) {
    LoomDisplayLink::tick(now);
  }
}

void loomReduceMotionChanged(bool reduceMotion) {
  reduceMotionNow.store(reduceMotion);
  sendMedia(currentColorScheme());
}

void rn_gpui_loom_configure(
    rust::Str settings,
    rust::Str snapshotDirectory,
    rust::Str appId,
    rust::Str bundleStamp,
    rust::Str locale) {
  std::string_view rest(settings.data(), settings.size());
  while (!rest.empty()) {
    const auto comma = rest.find(',');
    const auto pair = rest.substr(0, comma);
    rest = comma == std::string_view::npos ? std::string_view{}
                                           : rest.substr(comma + 1);
    const auto equals = pair.find('=');
    if (equals == std::string_view::npos) {
      continue;
    }
    const std::string name(pair.substr(0, equals));
    const std::string value(pair.substr(equals + 1));
    const auto id = LoomSettings::find(name.c_str());
    if (id == LoomSettingId::Count || LoomSettings::info(id).readOnly) {
      LOG(WARNING) << "[loom] there is no setting " << name;
      continue;
    }
    LoomSettings::set(id, std::atoi(value.c_str()));
  }
  {
    auto& identity = snapshotIdentity();
    std::lock_guard<std::mutex> lock(identity.mutex);
    identity.appId = std::string(appId);
    identity.bundleStamp = std::string(bundleStamp);
    identity.locale = std::string(locale);
  }
  if (LoomSettings::enabled(LoomSettingId::Snapshot)) {
    auto& store = LoomSnapshotStore::shared();
    store.setDirectory(std::string(snapshotDirectory));
    store.setLaunchKey("default");
    store.preload("default");
  }
}

void loomSurfaceStarting(float width, float height, float fontScale) {
  if (!LoomSettings::enabled(LoomSettingId::Snapshot)) {
    return;
  }
  LoomSnapshotEnv env;
  {
    auto& identity = snapshotIdentity();
    std::lock_guard<std::mutex> lock(identity.mutex);
    env.appVersion = identity.appId;
    env.buildNumber = identity.bundleStamp;
    env.locale = identity.locale;
  }
  if (!LoomSettings::enabled(LoomSettingId::SnapshotIgnoreSystemScheme)) {
    env.scheme = currentColorScheme();
  }
  env.fontScale = fontScale;
  env.width = width;
  env.height = height;
  env.osVersion = osName();
  LoomSnapshotStore::shared().setEnv(std::move(env));
}

bool rn_gpui_loom_any_source(uint32_t kind) {
  const auto* sources = touchSources(kind);
  return sources != nullptr &&
      sources->count.load(std::memory_order_acquire) != 0;
}

bool rn_gpui_loom_has_source(int32_t tag, uint32_t kind) {
  if (!rn_gpui_loom_any_source(kind)) {
    return false;
  }
  auto* sources = touchSources(kind);
  std::lock_guard<std::mutex> lock(sources->mutex);
  return sources->tags.contains(tag);
}

void rn_gpui_loom_state(int32_t tag, uint32_t kind, bool on) {
  loom_interaction::setState(tag, static_cast<LoomStateKind>(kind), on);
}

void rn_gpui_loom_scrolled(int32_t tag, float x, float y) {
  if (LoomSources::used() || loom_style_math::Env::used() ||
      LoomObserverSignals::scrollUsed()) {
    loom_sources::scrolled(tag, x, y);
  }
}

void rn_gpui_loom_panned(
    int32_t tag,
    float x,
    float y,
    bool active,
    float velocityX,
    float velocityY) {
  loom_sources::panned(tag, x, y, active, velocityX, velocityY, active ? 1 : 0);
}

void rn_gpui_loom_gestured(
    int32_t tag,
    float scale,
    float focalX,
    float focalY,
    bool pressed,
    int32_t fingers) {
  loom_sources::gestured(tag, scale, 0, focalX, focalY, pressed, fingers);
}

void rn_gpui_loom_pointed(int32_t tag, float x, float y, bool inside) {
  loom_sources::pointed(tag, x, y, inside);
}

} // namespace rngpui

#else

namespace rngpui {

void rn_gpui_loom_configure(
    rust::Str,
    rust::Str,
    rust::Str,
    rust::Str,
    rust::Str) {}
bool rn_gpui_loom_any_source(uint32_t) {
  return false;
}
bool rn_gpui_loom_has_source(int32_t, uint32_t) {
  return false;
}
void rn_gpui_loom_state(int32_t, uint32_t, bool) {}
void rn_gpui_loom_scrolled(int32_t, float, float) {}
void rn_gpui_loom_panned(int32_t, float, float, bool, float, float) {}
void rn_gpui_loom_gestured(int32_t, float, float, float, bool, int32_t) {}
void rn_gpui_loom_pointed(int32_t, float, float, bool) {}

} // namespace rngpui

#endif
