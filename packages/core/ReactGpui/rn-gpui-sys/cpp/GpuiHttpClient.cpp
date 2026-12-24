#include "GpuiHttpClient.h"
#include <react/io/BlobModule.h>
#include "GpuiNetworkConfig.h"
#include "GpuiNetworkRequest.h"

#include <curl/curl.h>

#include <folly/Uri.h>
#include <folly/io/IOBuf.h>
#include <glog/logging.h>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <thread>
#include <unordered_map>
#include <utility>
#include <vector>

namespace rngpui {
namespace {
using namespace facebook::react;

// curl_global_init() is not thread-safe and has to run before any other libcurl
// call, so every client construction goes through call_once().
void ensureCurlInitialized() {
  static std::once_flag once;
  std::call_once(once, []() { curl_global_init(CURL_GLOBAL_DEFAULT); });
}

struct SharedCookies {
  CURLSH* handle{curl_share_init()};
  std::mutex mutex;

  SharedCookies() {
    curl_share_setopt(handle, CURLSHOPT_LOCKFUNC, lock);
    curl_share_setopt(handle, CURLSHOPT_UNLOCKFUNC, unlock);
    curl_share_setopt(handle, CURLSHOPT_USERDATA, this);
    curl_share_setopt(handle, CURLSHOPT_SHARE, CURL_LOCK_DATA_COOKIE);
  }
  ~SharedCookies() {
    curl_share_cleanup(handle);
  }

  static void lock(CURL*, curl_lock_data, curl_lock_access, void* data) {
    static_cast<SharedCookies*>(data)->mutex.lock();
  }
  static void unlock(CURL*, curl_lock_data, void* data) {
    static_cast<SharedCookies*>(data)->mutex.unlock();
  }
};

SharedCookies& sharedCookies() {
  static SharedCookies cookies;
  return cookies;
}

// Shared by the worker thread and the token handed back to the caller: cancel()
// can be called from any thread at any time.
struct Cancellation {
  std::atomic<bool> cancelled{false};
};

std::atomic<uint64_t> httpRequestsInFlight{0};
std::mutex httpRequestsMutex;
std::unordered_map<std::string, uint64_t> httpRequestUrlsInFlight;

struct RequestActivity {
  explicit RequestActivity(const std::string& url) : url_(url) {
    httpRequestsInFlight.fetch_add(1, std::memory_order_relaxed);
    std::lock_guard<std::mutex> lock(httpRequestsMutex);
    ++httpRequestUrlsInFlight[url_];
  }
  ~RequestActivity() {
    httpRequestsInFlight.fetch_sub(1, std::memory_order_relaxed);
    std::lock_guard<std::mutex> lock(httpRequestsMutex);
    auto it = httpRequestUrlsInFlight.find(url_);
    if (it != httpRequestUrlsInFlight.end() && --it->second == 0) {
      httpRequestUrlsInFlight.erase(it);
    }
  }

 private:
  std::string url_;
};

struct Transfer {
  std::shared_ptr<Cancellation> cancellation;
  http::NetworkCallbacks callbacks;
  std::string body;
  http::Headers responseHeaders;
  int64_t receivedBytes{0};
  int64_t totalBytes{-1};
  // The length the server gives is then not the body's.
  bool compressed{false};
  int64_t uploadedBytes{0};
  int64_t totalUploadBytes{-1};
  CURL* handle{nullptr};
  bool responseReported{false};
};

// Reports the status and headers once, before the first part of the body.
void reportResponse(Transfer& transfer) {
  if (transfer.responseReported) {
    return;
  }
  transfer.responseReported = true;
  long status = 0;
  char* url = nullptr;
  curl_easy_getinfo(transfer.handle, CURLINFO_RESPONSE_CODE, &status);
  curl_easy_getinfo(transfer.handle, CURLINFO_EFFECTIVE_URL, &url);
  if (transfer.callbacks.onResponse) {
    transfer.callbacks.onResponse(
        static_cast<uint32_t>(status),
        transfer.responseHeaders,
        url == nullptr ? "" : url);
  }
}

bool isCancelled(const Transfer& transfer) {
  return transfer.cancellation->cancelled.load(std::memory_order_relaxed);
}

// Returning a short count makes libcurl abort the transfer with
// CURLE_WRITE_ERROR, which is how cancellation interrupts a download in
// progress.
size_t writeCallback(char* data, size_t size, size_t count, void* userData) {
  auto& transfer = *static_cast<Transfer*>(userData);
  if (isCancelled(transfer)) {
    return 0;
  }

  const auto length = static_cast<int64_t>(size * count);

  // `sendIncrementalUpdates` asks for the body as it arrives instead of one
  // buffer at the end; the two delivery styles are mutually exclusive.
  if (transfer.callbacks.sendIncrementalUpdates &&
      transfer.callbacks.onBodyIncremental) {
    reportResponse(transfer);
    const int64_t consumed = transfer.callbacks.onBodyIncremental(
        transfer.receivedBytes,
        transfer.totalBytes,
        folly::IOBuf::copyBuffer(data, static_cast<size_t>(length)));
    if (consumed < length) {
      return 0;
    }
  } else {
    transfer.body.append(data, static_cast<size_t>(length));
  }

  transfer.receivedBytes += length;
  if (transfer.callbacks.sendProgressUpdates &&
      transfer.callbacks.onBodyProgress) {
    transfer.callbacks.onBodyProgress(
        transfer.receivedBytes, transfer.totalBytes);
  }
  return size * count;
}

// libcurl hands the header block over one line at a time, status line first and
// a blank line last.
size_t headerCallback(char* data, size_t size, size_t count, void* userData) {
  auto& transfer = *static_cast<Transfer*>(userData);
  const size_t length = size * count;
  const std::string_view line(data, length);

  if (isCancelled(transfer)) {
    return 0;
  }
  if (line.starts_with("HTTP/")) {
    // libcurl reports each redirect/interim response header block. Only the
    // final response headers belong on the Fetch Response.
    transfer.responseHeaders.clear();
    transfer.compressed = false;
  }
  if (line == "\r\n" || line == "\n") {
    return length; // End of the response header block.
  }

  const size_t colon = line.find(':');
  if (colon != std::string_view::npos) {
    std::string_view name = line.substr(0, colon);
    std::string_view value = line.substr(colon + 1);
    while (!value.empty() && (value.front() == ' ' || value.front() == '\t')) {
      value.remove_prefix(1);
    }
    while (
        !value.empty() &&
        (value.back() == '\r' || value.back() == '\n' || value.back() == ' ')) {
      value.remove_suffix(1);
    }
    if (curl_strnequal(name.data(), "content-encoding", name.size()) &&
        name.size() == 16 && value != "identity") {
      transfer.compressed = true;
      transfer.totalBytes = -1;
    }
    transfer.responseHeaders.emplace_back(
        std::string(name), std::string(value));
  }
  return length;
}

// The callback that keeps cancellation responsive between writes and, as a
// side effect, tells us the expected body size for progress reporting.
int progressCallback(
    void* userData,
    curl_off_t dltotal,
    curl_off_t /*dlnow*/,
    curl_off_t ultotal,
    curl_off_t ulnow) {
  auto& transfer = *static_cast<Transfer*>(userData);
  if (dltotal > 0 && !transfer.compressed) {
    transfer.totalBytes = static_cast<int64_t>(dltotal);
  }
  if (ultotal >= 0) {
    transfer.totalUploadBytes = static_cast<int64_t>(ultotal);
  }
  if (ulnow >= 0 && static_cast<int64_t>(ulnow) != transfer.uploadedBytes) {
    transfer.uploadedBytes = static_cast<int64_t>(ulnow);
    if (transfer.callbacks.onUploadProgress) {
      transfer.callbacks.onUploadProgress(
          transfer.uploadedBytes, transfer.totalUploadBytes);
    }
  }
  return isCancelled(transfer) ? 1 : 0; // Non-zero aborts the transfer.
}

struct CurlHandle {
  CURL* handle{nullptr};
  curl_slist* headers{nullptr};
  curl_mime* mime{nullptr};

  ~CurlHandle() {
    if (mime != nullptr) {
      curl_mime_free(mime);
    }
    curl_slist_free_all(headers);
    if (handle != nullptr) {
      curl_easy_cleanup(handle);
    }
  }
};

std::optional<std::string> decodeBase64(std::string_view input) {
  static constexpr std::string_view alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string result;
  uint32_t value = 0;
  int bits = -8;
  for (char ch : input) {
    if (ch == '=') {
      break;
    }
    if (ch == ' ' || ch == '\r' || ch == '\n' || ch == '\t') {
      continue;
    }
    const auto index = alphabet.find(ch);
    if (index == std::string_view::npos) {
      return std::nullopt;
    }
    value = (value << 6) | static_cast<uint32_t>(index);
    bits += 6;
    if (bits >= 0) {
      result.push_back(static_cast<char>((value >> bits) & 0xff));
      bits -= 8;
    }
  }
  return result;
}

// The path of a `file:` URL, or `uri` itself when it is a path already.
std::string filePath(const std::string& uri) {
  if (!uri.starts_with("file://")) {
    return uri;
  }
  int length = 0;
  char* decoded = curl_easy_unescape(nullptr, uri.c_str() + 7, 0, &length);
  if (decoded == nullptr) {
    return uri.substr(7);
  }
  std::string path(decoded, static_cast<size_t>(length));
  curl_free(decoded);
#if defined(_WIN32)
  // `file:///C:/folder/file`
  if (path.size() > 2 && path[0] == '/' && path[2] == ':') {
    path.erase(0, 1);
  }
#endif
  return path;
}

bool addFormData(curl_mime* mime, const http::FormData& fields) {
  for (const auto& field : fields) {
    auto* part = curl_mime_addpart(mime);
    curl_mime_name(part, field.fieldName.c_str());
    std::string filename;
    for (const auto& [name, value] : field.headers) {
      if (name == "Content-Type" || name == "content-type") {
        curl_mime_type(part, value.c_str());
      } else if (
          name == "Content-Disposition" || name == "content-disposition") {
        const auto filenamePos = value.find("filename=\"");
        if (filenamePos != std::string::npos) {
          const auto start = filenamePos + 10;
          const auto end = value.find('"', start);
          if (end != std::string::npos) {
            filename = value.substr(start, end - start);
          }
        }
      }
    }
    if (field.string) {
      curl_mime_data(part, field.string->data(), field.string->size());
    } else if (field.uri) {
      const auto path = filePath(*field.uri);
      if (curl_mime_filedata(part, path.c_str()) != CURLE_OK) {
        return false;
      }
      if (!filename.empty()) {
        curl_mime_filename(part, filename.c_str());
      }
    }
  }
  return true;
}

// Without the query and the credentials, which can hold tokens.
std::string loggableUrl(std::string_view url) {
  auto text = std::string(url.substr(0, url.find_first_of("?#")));
  const auto scheme = text.find("://");
  if (scheme != std::string::npos) {
    const auto host = scheme + 3;
    const auto user = text.find('@', host);
    if (user != std::string::npos && user < text.find('/', host)) {
      text.erase(host, user + 1 - host);
    }
  }
  return text;
}

// One request, owned by the transfer thread once it is submitted.
struct Request {
  Request(
      Transfer requestTransfer,
      std::string requestMethod,
      std::string requestUrl,
      http::Headers requestHeaders,
      http::Body requestBody,
      uint32_t requestTimeout)
      : transfer(std::move(requestTransfer)),
        method(std::move(requestMethod)),
        url(std::move(requestUrl)),
        headers(std::move(requestHeaders)),
        body(std::move(requestBody)),
        timeout(requestTimeout),
        activity(url) {}

  void complete(std::string error, bool timeoutError) {
    if (transfer.callbacks.onResponseComplete) {
      transfer.callbacks.onResponseComplete(std::move(error), timeoutError);
    }
  }

  Transfer transfer;
  std::string method;
  std::string url;
  http::Headers headers;
  // libcurl reads the body during the transfer, without a copy.
  http::Body body;
  std::string decodedBody;
  uint32_t timeout;
  CurlHandle curl;
  size_t resolverAttempt{0};
  RequestActivity activity;
};

void serveBlob(Request& request) {
  auto& callbacks = request.transfer.callbacks;
  try {
    const folly::Uri uri(request.url);
    auto path = uri.path();
    while (!path.empty() && path.front() == '/') {
      path.erase(path.begin());
    }
    uint64_t offset = 0;
    uint64_t size = std::numeric_limits<uint64_t>::max();
    const auto query = uri.query();
    const auto offsetKey = query.find("offset=");
    if (offsetKey != std::string::npos) {
      offset = std::stoull(query.substr(offsetKey + 7));
    }
    const auto sizeKey = query.find("size=");
    if (sizeKey != std::string::npos) {
      size = std::stoull(query.substr(sizeKey + 5));
    }
    auto data = readBlob(path, offset, size);
    if (!data) {
      if (callbacks.onResponse) {
        callbacks.onResponse(404, {}, request.url);
      }
      request.complete("Blob URL is no longer available", false);
      return;
    }
    if (callbacks.onResponse) {
      callbacks.onResponse(
          200,
          {{"Content-Length", std::to_string(data->size())},
           {"Content-Type", "application/octet-stream"}},
          request.url);
    }
    if (callbacks.sendIncrementalUpdates && callbacks.onBodyIncremental) {
      callbacks.onBodyIncremental(
          0,
          static_cast<int64_t>(data->size()),
          folly::IOBuf::copyBuffer(*data));
    } else if (callbacks.onBody) {
      callbacks.onBody(folly::IOBuf::copyBuffer(*data));
    }
    request.complete("", false);
  } catch (const std::exception& error) {
    request.complete(std::string("Invalid Blob URL: ") + error.what(), false);
  }
}

// Sets the method and the body. libcurl's own options for GET, HEAD and POST
// let it follow redirects and end a response without a body as each requires.
// Returns why the body cannot be sent, or an empty string.
std::string setBody(Request& request) {
  auto* handle = request.curl.handle;
  const auto& body = request.body;
  const std::string* bytes = nullptr;
  if (body.formData) {
    request.curl.mime = curl_mime_init(handle);
    if (request.curl.mime == nullptr ||
        !addFormData(request.curl.mime, *body.formData)) {
      return "Invalid FormData request body";
    }
    curl_easy_setopt(handle, CURLOPT_MIMEPOST, request.curl.mime);
  } else if (body.blob) {
    return "Blob request body is no longer available";
  } else if (body.base64) {
    auto decoded = decodeBase64(*body.base64);
    if (!decoded) {
      return "Invalid base64 request body";
    }
    request.decodedBody = std::move(*decoded);
    bytes = &request.decodedBody;
  } else if (body.string.has_value()) {
    bytes = &*body.string;
  }
  if (bytes == nullptr && request.method == "POST" && !body.formData) {
    bytes = &request.decodedBody;
  }
  if (bytes != nullptr) {
    curl_easy_setopt(
        handle,
        CURLOPT_POSTFIELDSIZE_LARGE,
        static_cast<curl_off_t>(bytes->size()));
    curl_easy_setopt(handle, CURLOPT_POSTFIELDS, bytes->data());
  }
  if (request.method == "HEAD") {
    curl_easy_setopt(handle, CURLOPT_NOBODY, 1L);
  } else if (
      request.method != "POST" &&
      (request.method != "GET" || bytes != nullptr || body.formData)) {
    curl_easy_setopt(handle, CURLOPT_CUSTOMREQUEST, request.method.c_str());
  }
  return {};
}

// Returns why the request cannot be sent, or an empty string.
std::string prepare(Request& request) {
  auto& curl = request.curl;
  curl.handle = curl_easy_init();
  if (curl.handle == nullptr) {
    return "libcurl: could not create an easy handle";
  }
  for (const auto& [name, value] : request.headers) {
    if ((name + value).find_first_of("\r\n") != std::string::npos) {
      return "A request header contains a line break";
    }
    // libcurl sends an empty header only in this form.
    const std::string line = value.empty() ? name + ";" : name + ": " + value;
    curl.headers = curl_slist_append(curl.headers, line.c_str());
  }
  // Without this a large body waits for the server to ask for it.
  curl.headers = curl_slist_append(curl.headers, "Expect:");

  auto* handle = curl.handle;
  curl_easy_setopt(handle, CURLOPT_PRIVATE, &request);
  curl_easy_setopt(handle, CURLOPT_URL, request.url.c_str());
  curl_easy_setopt(handle, CURLOPT_USERAGENT, "react-native-gpui/0.1");
  applyNetworkConfig(handle, request.url);
  curl_easy_setopt(handle, CURLOPT_NOSIGNAL, 1L);
  curl_easy_setopt(
      handle, CURLOPT_FOLLOWLOCATION, static_cast<long>(CURLFOLLOW_OBEYCODE));
  curl_easy_setopt(handle, CURLOPT_SUPPRESS_CONNECT_HEADERS, 1L);
  curl_easy_setopt(handle, CURLOPT_ACCEPT_ENCODING, "");
  curl_easy_setopt(handle, CURLOPT_SHARE, sharedCookies().handle);
  if (request.body.withCredentials) {
    // Enables libcurl's in-memory cookie engine. Cookie data is shared between
    // requests for the lifetime of the process and is never written to disk.
    curl_easy_setopt(handle, CURLOPT_COOKIEFILE, "");
  }
  curl_easy_setopt(handle, CURLOPT_WRITEFUNCTION, writeCallback);
  curl_easy_setopt(handle, CURLOPT_WRITEDATA, &request.transfer);
  curl_easy_setopt(handle, CURLOPT_HEADERFUNCTION, headerCallback);
  curl_easy_setopt(handle, CURLOPT_HEADERDATA, &request.transfer);
  curl_easy_setopt(handle, CURLOPT_NOPROGRESS, 0L);
  curl_easy_setopt(handle, CURLOPT_XFERINFOFUNCTION, progressCallback);
  curl_easy_setopt(handle, CURLOPT_XFERINFODATA, &request.transfer);
  curl_easy_setopt(handle, CURLOPT_HTTPHEADER, curl.headers);
  if (request.timeout > 0) {
    // `XMLHttpRequest.timeout` is in milliseconds, 0 meaning "no timeout".
    curl_easy_setopt(
        handle, CURLOPT_TIMEOUT_MS, static_cast<long>(request.timeout));
  }
  request.transfer.handle = handle;
  return setBody(request);
}

void finish(Request& request, CURLcode result) {
  auto& transfer = request.transfer;
  if (isCancelled(transfer)) {
    request.complete("Request cancelled", false);
    return;
  }
  if (result != CURLE_OK) {
    const auto* error = curl_easy_strerror(result);
    LOG(ERROR) << "[gpui-http] " << request.method << " "
               << loggableUrl(request.url) << " failed: " << error;
    request.complete(error, result == CURLE_OPERATION_TIMEDOUT);
    return;
  }
  reportResponse(transfer);
  if (transfer.callbacks.onBody && !transfer.callbacks.sendIncrementalUpdates) {
    transfer.callbacks.onBody(folly::IOBuf::copyBuffer(transfer.body));
  }
  request.complete("", false);
}

// Runs every request on one thread, so they share open connections. It lives as
// long as the process.
class HttpTransfers {
 public:
  static HttpTransfers& shared() {
    static auto* transfers = new HttpTransfers();
    return *transfers;
  }

  void submit(std::unique_ptr<Request> request) {
    {
      std::lock_guard<std::mutex> lock(mutex_);
      submitted_.push_back(std::move(request));
    }
    wake();
  }

  void wake() {
    curl_multi_wakeup(multi_);
  }

 private:
  HttpTransfers() : multi_(curl_multi_init()) {
    // What browsers allow each host.
    curl_multi_setopt(multi_, CURLMOPT_MAX_HOST_CONNECTIONS, 6L);
    std::thread([this]() { run(); }).detach();
  }

  [[noreturn]] void run() {
    while (true) {
      std::vector<std::unique_ptr<Request>> submitted;
      {
        std::lock_guard<std::mutex> lock(mutex_);
        submitted.swap(submitted_);
      }
      for (auto& request : submitted) {
        start(std::move(request));
      }
      endCancelled();
      int running = 0;
      curl_multi_perform(multi_, &running);
      int left = 0;
      while (const auto* message = curl_multi_info_read(multi_, &left)) {
        if (message->msg == CURLMSG_DONE) {
          end(message->easy_handle, message->data.result);
        }
      }
      curl_multi_poll(multi_, nullptr, 0, 1000, nullptr);
    }
  }

  void start(std::unique_ptr<Request> request) {
    if (request->url.starts_with("blob:")) {
      serveBlob(*request);
      return;
    }
    if (auto error = prepare(*request); !error.empty()) {
      request->complete(std::move(error), false);
      return;
    }
    auto* handle = request->curl.handle;
    active_.emplace(handle, std::move(request));
    curl_multi_add_handle(multi_, handle);
  }

  void end(CURL* handle, CURLcode result) {
    const auto found = active_.find(handle);
    if (found == active_.end()) {
      return;
    }
    auto& request = *found->second;
    curl_multi_remove_handle(multi_, handle);
    // A name the DNS-over-HTTPS server could not give goes to the next server,
    // then to the system resolver, as long as nothing has come back yet.
    if (result == CURLE_COULDNT_RESOLVE_HOST &&
        request.transfer.responseHeaders.empty() &&
        !isCancelled(request.transfer) &&
        fallBackResolver(handle, request.resolverAttempt)) {
      curl_multi_add_handle(multi_, handle);
      return;
    }
    const auto owned = std::move(found->second);
    active_.erase(found);
    finish(*owned, result);
  }

  // libcurl notices a cancelled transfer only when it has something to do.
  void endCancelled() {
    std::vector<CURL*> cancelled;
    for (const auto& [handle, request] : active_) {
      if (isCancelled(request->transfer)) {
        cancelled.push_back(handle);
      }
    }
    for (auto* handle : cancelled) {
      end(handle, CURLE_ABORTED_BY_CALLBACK);
    }
  }

  CURLM* multi_;
  std::mutex mutex_;
  std::vector<std::unique_ptr<Request>> submitted_;
  std::unordered_map<CURL*, std::unique_ptr<Request>> active_;
};

class CurlRequestToken final : public http::IRequestToken {
 public:
  explicit CurlRequestToken(std::shared_ptr<Cancellation> cancellation)
      : cancellation_(std::move(cancellation)) {}

  void cancel() noexcept override {
    cancellation_->cancelled.store(true, std::memory_order_relaxed);
    HttpTransfers::shared().wake();
  }

 private:
  std::shared_ptr<Cancellation> cancellation_;
};

class CurlHttpClient final : public IHttpClient {
 public:
  std::unique_ptr<http::IRequestToken> sendRequest(
      http::NetworkCallbacks&& callbacks,
      const std::string& method,
      const std::string& url,
      const http::Headers& headers = {},
      const http::Body& body = {},
      uint32_t timeout = 0,
      std::optional<std::string> /*loggingId*/ = std::nullopt) override {
    ensureCurlInitialized();

    auto cancellation = std::make_shared<Cancellation>();
    Transfer transfer;
    transfer.cancellation = cancellation;
    transfer.callbacks = std::move(callbacks);

    // Read before returning: JavaScript can release the blob after that.
    http::Body requestBody = body;
    if (body.blob) {
      if (auto bytes =
              readBlob(body.blob->blobId, body.blob->offset, body.blob->size)) {
        requestBody.string = std::move(*bytes);
        requestBody.blob.reset();
      }
    }

    HttpTransfers::shared().submit(std::make_unique<Request>(
        std::move(transfer),
        method == "get" ? "GET" : method,
        url,
        headers,
        std::move(requestBody),
        timeout));

    return std::make_unique<CurlRequestToken>(std::move(cancellation));
  }
};

} // namespace

extern "C" uint64_t rn_gpui_http_requests_in_flight() noexcept {
  return httpRequestsInFlight.load(std::memory_order_relaxed);
}

extern "C" uint64_t rn_gpui_http_requests_not_ignored(
    const char* newline_separated_patterns) noexcept {
  std::lock_guard<std::mutex> lock(httpRequestsMutex);
  uint64_t count = 0;
  for (const auto& [url, active] : httpRequestUrlsInFlight) {
    bool ignored = false;
    if (newline_separated_patterns != nullptr) {
      const std::string patterns(newline_separated_patterns);
      size_t start = 0;
      while (start <= patterns.size()) {
        const auto end = patterns.find('\n', start);
        const auto pattern = patterns.substr(start, end - start);
        if (!pattern.empty() && url.find(pattern) != std::string::npos) {
          ignored = true;
          break;
        }
        if (end == std::string::npos)
          break;
        start = end + 1;
      }
    }
    if (!ignored)
      count += active;
  }
  return count;
}

HttpClientFactory gpui_http_client_factory() {
  return []() -> std::unique_ptr<IHttpClient> {
    return std::make_unique<CurlHttpClient>();
  };
}

bool gpui_http_client_clear_cookies() {
  ensureCurlInitialized();
  CURL* handle = curl_easy_init();
  if (handle == nullptr) {
    return false;
  }
  curl_easy_setopt(handle, CURLOPT_SHARE, sharedCookies().handle);
  curl_easy_setopt(handle, CURLOPT_COOKIEFILE, "");
  const auto result = curl_easy_setopt(handle, CURLOPT_COOKIELIST, "ALL");
  curl_easy_cleanup(handle);
  return result == CURLE_OK;
}

} // namespace rngpui
