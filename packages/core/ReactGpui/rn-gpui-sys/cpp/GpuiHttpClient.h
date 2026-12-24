// ReactHost's constructor throws unless an HttpClientFactory is in the
// ContextContainer.
#pragma once

#include <react/http/IHttpClient.h>
#include <cstdint>
#include <functional>
#include <string>

namespace rngpui {
facebook::react::HttpClientFactory gpui_http_client_factory();
bool gpui_http_client_clear_cookies();

/// Turns the bytes of a text into UTF-8, part by part.
using TextDecode =
    std::function<std::string(const std::string& bytes, bool last)>;
/// The decoder for `charset`, or none when the text is UTF-8 already.
TextDecode gpui_text_decoder(const std::string& charset);
extern "C" uint64_t rn_gpui_http_requests_in_flight() noexcept;
extern "C" uint64_t rn_gpui_http_requests_not_ignored(
    const char* newline_separated_patterns) noexcept;

} // namespace rngpui
