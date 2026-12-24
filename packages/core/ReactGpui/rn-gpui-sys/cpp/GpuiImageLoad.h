// The ImageManager override is compiled as part of ReactCommon, which must not
// see the cxx bridge headers, so it starts loads through this plain
// function-pointer table.
#pragma once

#include <algorithm>
#include <cstdint>
#include <functional>
#include <string>
#include <utility>
#include <vector>

namespace rngpui {
using GpuiImageHeaders = std::vector<std::pair<std::string, std::string>>;

// The one string that names an image from here on. The headers its request
// needs travel in the fragment, which no server is sent, so the same address
// asked for with other headers is another image.
inline std::string imageRequestUri(
    const std::string& uri,
    GpuiImageHeaders headers) {
  std::string lines;
  std::sort(headers.begin(), headers.end());
  for (const auto& [name, value] : headers) {
    const auto line = name + ":" + value;
    if (line.find_first_of("\r\n") == std::string::npos) {
      lines += line + "\n";
    }
  }
  if (lines.empty() || !uri.starts_with("http")) {
    return uri;
  }
  auto named = uri + "#rn-gpui-headers=";
  constexpr char digits[] = "0123456789abcdef";
  for (const unsigned char byte : lines) {
    named += digits[byte >> 4];
    named += digits[byte & 15];
  }
  return named;
}

using GpuiImageProgress = std::function<
    void(float progress, std::int64_t loaded, std::int64_t total)>;
using GpuiImageDone = std::function<
    void(double imageWidth, double imageHeight, const char* errorMessage)>;

struct GpuiImageLoadTable {
  // Starts loading `uri`. `progress` may be called any number of times first;
  // `done` is called once, with an error message on failure.
  void (*start)(
      const std::string& uri,
      GpuiImageProgress progress,
      GpuiImageDone done);
};

// Defined in ReactCommonOverrides/.../ImageManager.cpp. Installed once by
// GpuiHost before any surface is started. Without a table a request never
// completes, as before.
void setGpuiImageLoadTable(const GpuiImageLoadTable& table);
const GpuiImageLoadTable* gpuiImageLoadTable();
} // namespace rngpui
