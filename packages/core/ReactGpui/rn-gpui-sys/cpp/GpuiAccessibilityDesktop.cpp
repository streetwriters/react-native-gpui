// Accessibility settings on Windows and Linux: the same C entry points
// GpuiAccessibilityMac.mm provides, backed by SystemParametersInfo and the
// registry on Windows, and gsettings on Linux. A thread reads them again when
// Windows announces a change, and every two seconds on Linux.

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <mutex>
#include <string>
#include <thread>

#if defined(_WIN32)
#include <windows.h>
#endif

extern "C" void rn_gpui_accessibility_setting_changed(
    const char* eventName,
    bool enabled);

namespace {

#if defined(_WIN32)

bool systemParameterFlag(UINT action) {
  BOOL value = FALSE;
  return SystemParametersInfoW(action, 0, &value, 0) && value;
}

bool readReduceMotion() {
  BOOL animations = TRUE;
  if (!SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &animations, 0)) {
    return false;
  }
  return !animations;
}

bool readScreenReader() {
  return systemParameterFlag(SPI_GETSCREENREADER);
}

bool readIncreaseContrast() {
  HIGHCONTRASTW contrast{};
  contrast.cbSize = sizeof(contrast);
  return SystemParametersInfoW(
             SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0) &&
      (contrast.dwFlags & HCF_HIGHCONTRASTON) != 0;
}

constexpr const wchar_t* kPersonalizeKey =
    L"Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";

bool readReduceTransparency() {
  DWORD enabled = 1;
  DWORD size = sizeof(enabled);
  const LSTATUS status = RegGetValueW(
      HKEY_CURRENT_USER,
      kPersonalizeKey,
      L"EnableTransparency",
      RRF_RT_REG_DWORD,
      nullptr,
      &enabled,
      &size);
  return status == ERROR_SUCCESS && enabled == 0;
}

#else

// `gsettings get <schema> <key>` printed without the trailing newline, or an
// empty string when gsettings or the key is missing.
std::string gsettings(const char* schema, const char* key) {
  const std::string command =
      std::string("gsettings get ") + schema + " " + key + " 2>/dev/null";
  FILE* pipe = popen(command.c_str(), "r");
  if (pipe == nullptr) {
    return {};
  }
  std::string output;
  char buffer[64];
  while (fgets(buffer, sizeof(buffer), pipe) != nullptr) {
    output += buffer;
  }
  pclose(pipe);
  while (!output.empty() && (output.back() == '\n' || output.back() == ' ')) {
    output.pop_back();
  }
  return output;
}

bool readReduceMotion() {
  return gsettings("org.gnome.desktop.interface", "enable-animations") ==
      "false";
}

bool readScreenReader() {
  return gsettings(
             "org.gnome.desktop.a11y.applications", "screen-reader-enabled") ==
      "true";
}

bool readIncreaseContrast() {
  return gsettings("org.gnome.desktop.a11y.interface", "high-contrast") ==
      "true";
}

bool readReduceTransparency() {
  return false;
}

#endif

// Reports each setting that differs from the last time it was read.
class Settings {
 public:
  void update() {
    changed("reduceMotionChanged", reduceMotion_, readReduceMotion());
    changed("screenReaderChanged", screenReader_, readScreenReader());
    changed(
        "darkerSystemColorsChanged", increaseContrast_, readIncreaseContrast());
    changed(
        "reduceTransparencyChanged",
        reduceTransparency_,
        readReduceTransparency());
  }

 private:
  static void changed(const char* name, bool& last, bool now) {
    if (now != last) {
      last = now;
      rn_gpui_accessibility_setting_changed(name, now);
    }
  }

  bool reduceMotion_ = readReduceMotion();
  bool screenReader_ = readScreenReader();
  bool increaseContrast_ = readIncreaseContrast();
  bool reduceTransparency_ = readReduceTransparency();
};

struct Observer {
  std::mutex mutex;
  std::condition_variable wake;
  std::thread thread;
  bool stopping = false;
  bool running = false;
#if defined(_WIN32)
  HANDLE stop = CreateEventW(nullptr, FALSE, FALSE, nullptr);
#endif
};

Observer& observer() {
  static Observer instance;
  return instance;
}

#if defined(_WIN32)

LRESULT CALLBACK
settingsWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
  if (message == WM_SETTINGCHANGE) {
    if (auto* settings = reinterpret_cast<Settings*>(
            GetWindowLongPtrW(window, GWLP_USERDATA))) {
      settings->update();
    }
  }
  return DefWindowProcW(window, message, wParam, lParam);
}

void observe() {
  Settings settings;
  // WM_SETTINGCHANGE goes to top-level windows only, hidden ones included.
  WNDCLASSW windowClass{};
  windowClass.lpfnWndProc = settingsWindowProc;
  windowClass.hInstance = GetModuleHandleW(nullptr);
  windowClass.lpszClassName = L"RnGpuiAccessibilitySettings";
  RegisterClassW(&windowClass);
  HWND window = CreateWindowExW(
      WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
      windowClass.lpszClassName,
      L"",
      WS_POPUP,
      0,
      0,
      0,
      0,
      nullptr,
      nullptr,
      windowClass.hInstance,
      nullptr);
  if (window != nullptr) {
    SetWindowLongPtrW(
        window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(&settings));
  }

  // Transparency has no system parameter: its registry key is watched.
  HKEY key = nullptr;
  HANDLE keyChanged = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  RegOpenKeyExW(HKEY_CURRENT_USER, kPersonalizeKey, 0, KEY_NOTIFY, &key);
  const auto watchKey = [&] {
    if (key != nullptr) {
      RegNotifyChangeKeyValue(
          key, FALSE, REG_NOTIFY_CHANGE_LAST_SET, keyChanged, TRUE);
    }
  };
  watchKey();
  // A change made before the window and the watch were there.
  settings.update();

  const HANDLE events[] = {observer().stop, keyChanged};
  while (true) {
    const DWORD woken =
        MsgWaitForMultipleObjects(2, events, FALSE, INFINITE, QS_ALLINPUT);
    if (woken == WAIT_OBJECT_0 + 1) {
      watchKey();
      settings.update();
    } else if (woken == WAIT_OBJECT_0 + 2) {
      MSG message;
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
        DispatchMessageW(&message);
      }
    } else {
      break;
    }
  }

  if (key != nullptr) {
    RegCloseKey(key);
  }
  CloseHandle(keyChanged);
  if (window != nullptr) {
    DestroyWindow(window);
  }
}

#else

void observe() {
  auto& state = observer();
  Settings settings;
  std::unique_lock<std::mutex> lock(state.mutex);
  while (!state.wake.wait_for(
      lock, std::chrono::seconds(2), [&] { return state.stopping; })) {
    lock.unlock();
    settings.update();
    lock.lock();
  }
}

#endif

} // namespace

extern "C" bool rn_gpui_get_reduce_motion() {
  return readReduceMotion();
}

extern "C" bool rn_gpui_get_reduce_transparency() {
  return readReduceTransparency();
}

extern "C" bool rn_gpui_get_increase_contrast() {
  return readIncreaseContrast();
}

extern "C" bool rn_gpui_get_invert_colors() {
  return false;
}

extern "C" bool rn_gpui_get_voice_over() {
  return readScreenReader();
}

namespace {
std::atomic<void (*)(const char*, int)> announceHandler{nullptr};
} // namespace

// The application shows an announcement as a live region of its own window, so
// the screen reader reads it as it reads any other live region change.
extern "C" void rn_gpui_set_announce_handler(
    void (*handler)(const char*, int)) {
  announceHandler.store(handler);
}

extern "C" void rn_gpui_announce_accessibility(const char* text, int priority) {
  if (auto handler = announceHandler.load()) {
    handler(text, priority);
  }
}

extern "C" void rn_gpui_start_accessibility_observing() {
  auto& state = observer();
  std::lock_guard<std::mutex> lock(state.mutex);
  if (state.running) {
    return;
  }
  state.running = true;
  state.stopping = false;
  state.thread = std::thread(observe);
}

extern "C" void rn_gpui_stop_accessibility_observing() {
  auto& state = observer();
  {
    std::lock_guard<std::mutex> lock(state.mutex);
    if (!state.running) {
      return;
    }
    state.stopping = true;
  }
#if defined(_WIN32)
  SetEvent(state.stop);
#endif
  state.wake.notify_all();
  if (state.thread.joinable()) {
    state.thread.join();
  }
  std::lock_guard<std::mutex> lock(state.mutex);
  state.running = false;
}
