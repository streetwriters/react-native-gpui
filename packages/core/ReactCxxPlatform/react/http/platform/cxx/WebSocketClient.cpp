/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

#include "WebSocketClient.h"

#include <boost/asio/connect.hpp>
#include <boost/asio/post.hpp>
#include <boost/asio/ssl.hpp>
#include <boost/asio/steady_timer.hpp>
#include <boost/beast/core.hpp>
#include <boost/beast/core/detail/base64.hpp>
#include <boost/beast/http.hpp>
#include <boost/beast/ssl.hpp>
#include <boost/beast/websocket.hpp>
#include <folly/Uri.h>
#include <folly/system/ThreadName.h>
#include <glog/logging.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <react/debug/react_native_assert.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <deque>
#include <mutex>
#include <optional>
#include <thread>
#include <utility>
#include <variant>
#include <vector>
#if defined(__APPLE__)
#include <Security/Security.h>
#endif

namespace rngpui {
/// The file the system keeps its trusted certificates in, or an empty string
/// where they are not in a file (GpuiNetworkConfig.cpp).
std::string systemCaBundle();
/// Makes a TLS context ask Windows whether to trust a server
/// (GpuiCertificates.cpp).
void verifyWithSystem(SSL_CTX* context, const std::string& hostname);
/// The URL of the proxy a WebSocket to `url` goes through, or an empty string
/// (GpuiNetworkConfig.cpp).
std::string webSocketProxy(const std::string& url);
} // namespace rngpui

namespace facebook::react {

namespace {
std::atomic<uint64_t> webSocketMessagesInFlight{0};

using PlainWebSocket =
    boost::beast::websocket::stream<boost::asio::ip::tcp::socket>;
using TlsWebSocket = boost::beast::websocket::stream<
    boost::beast::ssl_stream<boost::asio::ip::tcp::socket>>;
using AnyWebSocket = std::variant<PlainWebSocket, TlsWebSocket>;

#if defined(__APPLE__)
bool verifyWithMacSystemTrust(
    const std::string& hostname,
    X509_STORE_CTX* storeContext) {
  CFMutableArrayRef certificates =
      CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks);
  if (certificates == nullptr) {
    return false;
  }

  auto* chain = X509_STORE_CTX_get0_chain(storeContext);
  const int certificateCount = chain == nullptr ? 0 : sk_X509_num(chain);
  for (int index = 0; index < certificateCount; ++index) {
    auto* certificate = sk_X509_value(chain, index);
    const int encodedSize = i2d_X509(certificate, nullptr);
    if (encodedSize <= 0) {
      CFRelease(certificates);
      return false;
    }
    std::vector<unsigned char> encoded(static_cast<size_t>(encodedSize));
    auto* encodedCursor = encoded.data();
    i2d_X509(certificate, &encodedCursor);
    CFDataRef data = CFDataCreate(
        kCFAllocatorDefault,
        encoded.data(),
        static_cast<CFIndex>(encoded.size()));
    SecCertificateRef secCertificate =
        SecCertificateCreateWithData(kCFAllocatorDefault, data);
    CFRelease(data);
    if (secCertificate == nullptr) {
      CFRelease(certificates);
      return false;
    }
    CFArrayAppendValue(certificates, secCertificate);
    CFRelease(secCertificate);
  }

  CFStringRef host = CFStringCreateWithCString(
      kCFAllocatorDefault, hostname.c_str(), kCFStringEncodingUTF8);
  SecPolicyRef policy = SecPolicyCreateSSL(true, host);
  CFRelease(host);
  SecTrustRef trust = nullptr;
  const auto createStatus =
      SecTrustCreateWithCertificates(certificates, policy, &trust);
  CFRelease(policy);
  CFRelease(certificates);
  if (createStatus != errSecSuccess || trust == nullptr) {
    return false;
  }
  const bool trusted = SecTrustEvaluateWithError(trust, nullptr);
  CFRelease(trust);
  return trusted;
}
#endif

} // namespace

extern "C" uint64_t rn_gpui_websocket_messages_in_flight() noexcept {
  return webSocketMessagesInFlight.load(std::memory_order_relaxed);
}

// Counts a message until it is written or dropped.
struct MessageInFlight {
  MessageInFlight() {
    webSocketMessagesInFlight.fetch_add(1, std::memory_order_relaxed);
  }
  ~MessageInFlight() {
    webSocketMessagesInFlight.fetch_sub(1, std::memory_order_relaxed);
  }
  MessageInFlight(const MessageInFlight&) = delete;
  MessageInFlight& operator=(const MessageInFlight&) = delete;
};

struct OutgoingMessage {
  std::string data;
  bool binary;
  MessageInFlight counted;

  OutgoingMessage(std::string bytes, bool isBinary)
      : data(std::move(bytes)), binary(isBinary) {}
};

// How long a connection may take to open, and a close to be answered.
constexpr std::chrono::seconds kConnectTimeout{30};
constexpr std::chrono::seconds kCloseTimeout{3};

// Everything below `post` runs on the I/O thread, so the socket and the queue
// need no lock.
struct WebSocketClient::Impl final : public std::enable_shared_from_this<Impl> {
  template <typename Work>
  void post(Work&& work) {
    // Weak, for work that arrives after the I/O thread has ended.
    boost::asio::post(
        ioContext_,
        [weak = weak_from_this(), work = std::forward<Work>(work)]() {
          if (auto self = weak.lock()) {
            work(*self);
          }
        });
  }

  template <typename Work>
  void withSocket(Work&& work) {
    std::visit(std::forward<Work>(work), *ws_);
  }

  void send(std::shared_ptr<OutgoingMessage> message);
  void open();
  void tunnel();
  void connected();
  void handshake();
  std::string authority() const;
  void opened(boost::system::error_code ec);
  void failed(const std::string& error);
  void listen();
  void write();
  void startClose(uint16_t code, const std::string& reason);
  void sendClose();
  void closed(uint16_t code, const std::string& reason);
  void shutDown();

  // Runs `callback` unless the client is being destroyed. Its destructor takes
  // the same lock, so no callback runs after it returns.
  template <typename Callback, typename... Args>
  void notify(const Callback& callback, const Args&... args) {
    std::lock_guard<std::recursive_mutex> lock(callbacksMutex_);
    if (!detached_ && callback) {
      // A copy: the callback can replace itself or destroy the client.
      const Callback current = callback;
      current(args...);
    }
  }

  std::recursive_mutex callbacksMutex_;
  bool detached_{false};
  OnConnectCallback onConnectCallback_;
  OnClosedCallback onClosedCallback_;
  OnMessageCallback onMessageCallback_;
  OnMessageFrameCallback onMessageFrameCallback_;
  OnClosedFrameCallback onClosedFrameCallback_;

  std::optional<folly::Uri> uri_;
  std::optional<folly::Uri> proxy_;
  std::vector<std::pair<std::string, std::string>> headers_;
  std::vector<std::string> protocols_;
  // Written before the connect callback runs, and read from it.
  std::string protocol_;

  boost::asio::io_context ioContext_;
  boost::asio::ip::tcp::resolver resolver_{ioContext_};
  boost::asio::steady_timer deadline_{ioContext_};
  boost::asio::ssl::context tlsContext_{boost::asio::ssl::context::tls_client};
  std::optional<AnyWebSocket> ws_;
  boost::beast::multi_buffer buffer_;
  boost::beast::websocket::response_type response_;
  // The proxy's answer to CONNECT, which has no body.
  std::optional<boost::beast::http::response_parser<
      boost::beast::http::empty_body>>
      proxyResponse_;

  std::deque<std::shared_ptr<OutgoingMessage>> messagesOut_;
  bool isOpen_{false};
  bool isWriting_{false};
  bool isClosing_{false};
  bool isClosed_{false};
  uint16_t closeCode_{1000};
  std::string closeReason_;
  // Set on the client's thread.
  std::atomic<bool> started_{false};
};

WebSocketClient::WebSocketClient() noexcept
    : impl_(std::make_shared<WebSocketClient::Impl>()) {}

WebSocketClient::~WebSocketClient() {
  {
    std::lock_guard<std::recursive_mutex> lock(impl_->callbacksMutex_);
    impl_->detached_ = true;
  }
  close(1000, "");
}

void WebSocketClient::setOnClosedCallback(
    OnClosedCallback&& callback) noexcept {
  std::lock_guard<std::recursive_mutex> lock(impl_->callbacksMutex_);
  impl_->onClosedCallback_ = std::move(callback);
}

void WebSocketClient::setOnMessageCallback(
    OnMessageCallback&& callback) noexcept {
  std::lock_guard<std::recursive_mutex> lock(impl_->callbacksMutex_);
  impl_->onMessageCallback_ = std::move(callback);
}

void WebSocketClient::setOnMessageFrameCallback(
    OnMessageFrameCallback&& callback) noexcept {
  std::lock_guard<std::recursive_mutex> lock(impl_->callbacksMutex_);
  impl_->onMessageFrameCallback_ = std::move(callback);
}

void WebSocketClient::setOnClosedFrameCallback(
    OnClosedFrameCallback&& callback) noexcept {
  std::lock_guard<std::recursive_mutex> lock(impl_->callbacksMutex_);
  impl_->onClosedFrameCallback_ = std::move(callback);
}

void WebSocketClient::setHandshake(
    std::vector<std::pair<std::string, std::string>> headers,
    std::vector<std::string> protocols) {
  impl_->headers_ = std::move(headers);
  impl_->protocols_ = std::move(protocols);
}

std::string WebSocketClient::protocol() const {
  return impl_->protocol_;
}

void WebSocketClient::connect(
    const std::string& url,
    OnConnectCallback&& callback) {
  if (impl_->started_.exchange(true)) {
    react_native_assert(false && "WebSocketClient::connect() called twice");
    return;
  }
  impl_->onConnectCallback_ = std::move(callback);

  // React Native hands its own clients http(s) URLs (Metro's HMR client opens
  // `http://host:port/hot`) and every platform's socket takes them as ws(s).
  std::string address = url;
  if (address.starts_with("http:") || address.starts_with("https:")) {
    address.replace(0, 4, "ws");
  }
  try {
    impl_->uri_ = folly::Uri{address};
  } catch (const std::exception&) {
    impl_->failed("The WebSocket URL is not valid");
    return;
  }
  if (impl_->uri_->scheme() != "ws" && impl_->uri_->scheme() != "wss") {
    impl_->failed("WebSocket URL must use ws:// or wss://");
    return;
  }
  const auto breaksLine = [](const std::string& text) {
    return text.find_first_of("\r\n") != std::string::npos;
  };
  for (const auto& [name, value] : impl_->headers_) {
    if (breaksLine(name) || breaksLine(value)) {
      impl_->failed("A WebSocket header contains a line break");
      return;
    }
  }

  impl_->post([](Impl& impl) { impl.open(); });
  static std::atomic<int32_t> threadCount{0};
  std::thread([impl = impl_, id = threadCount++]() {
    folly::setThreadName("WebSocket" + std::to_string(id));
    try {
      impl->ioContext_.run();
    } catch (const std::exception& error) {
      LOG(ERROR) << "[gpui-ws] " << error.what();
    }
  }).detach();
}

void WebSocketClient::close(const std::string& reason) {
  close(1000, reason);
}

void WebSocketClient::close(uint16_t code, const std::string& reason) {
  impl_->post([code, reason](Impl& impl) { impl.startClose(code, reason); });
}

void WebSocketClient::send(const std::string& message) {
  impl_->send(std::make_shared<OutgoingMessage>(message, false));
}

void WebSocketClient::sendBinary(const std::string& bytes) {
  impl_->send(std::make_shared<OutgoingMessage>(bytes, true));
}

void WebSocketClient::ping() {
  impl_->post([](Impl& impl) {
    if (!impl.isOpen_ || impl.isClosing_) {
      return;
    }
    impl.withSocket([self = impl.shared_from_this()](auto& socket) {
      socket.async_ping({}, [self](boost::beast::error_code ec) {
        if (ec && !self->isClosing_) {
          LOG(ERROR) << "Error pinging websocket: " << ec.message();
        }
      });
    });
  });
}

void WebSocketClient::Impl::send(std::shared_ptr<OutgoingMessage> message) {
  post([message = std::move(message)](Impl& impl) {
    if (!impl.isClosing_) {
      impl.messagesOut_.push_back(message);
      impl.write();
    }
  });
}

void WebSocketClient::Impl::open() {
  if (isClosing_) {
    return;
  }
  deadline_.expires_after(kConnectTimeout);
  deadline_.async_wait([weak = weak_from_this()](boost::system::error_code ec) {
    if (auto self = weak.lock(); self && !ec && !self->isOpen_) {
      self->failed("The connection timed out");
    }
  });

  const bool secure = uri_->scheme() == "wss";
  const auto hostname = uri_->hostname();
  if (secure) {
    try {
      if (const auto bundle = rngpui::systemCaBundle(); !bundle.empty()) {
        tlsContext_.load_verify_file(bundle);
      } else {
        tlsContext_.set_default_verify_paths();
      }
    } catch (const std::exception& error) {
      LOG(WARNING) << "[gpui-ws] OpenSSL default trust paths unavailable: "
                   << error.what();
    }
    tlsContext_.set_verify_mode(boost::asio::ssl::verify_peer);
    rngpui::verifyWithSystem(tlsContext_.native_handle(), hostname);
    ws_.emplace(std::in_place_type<TlsWebSocket>, ioContext_, tlsContext_);
    auto& tls = std::get<TlsWebSocket>(*ws_);
    tls.next_layer().set_verify_callback(
        [hostname](
            bool preverified, boost::asio::ssl::verify_context& verifyContext) {
          if (boost::asio::ssl::host_name_verification(hostname)(
                  preverified, verifyContext)) {
            return true;
          }
#if defined(__APPLE__)
          return verifyWithMacSystemTrust(
              hostname, verifyContext.native_handle());
#else
          return false;
#endif
        });
    if (SSL_set_tlsext_host_name(
            tls.next_layer().native_handle(), hostname.c_str()) != 1) {
      failed("Could not configure TLS server name");
      return;
    }
  } else {
    ws_.emplace(std::in_place_type<PlainWebSocket>, ioContext_);
  }

  auto connectTo = hostname;
  int port = uri_->port() == 0 ? (secure ? 443 : 80) : uri_->port();
  if (const auto proxy = rngpui::webSocketProxy(uri_->str()); !proxy.empty()) {
    try {
      proxy_ = folly::Uri{proxy};
    } catch (const std::exception&) {
      failed("The proxy's address is not valid");
      return;
    }
    if (proxy_->scheme() == "http") {
      connectTo = proxy_->hostname();
      port = proxy_->port();
    } else {
      LOG(WARNING) << "[gpui-ws] WebSockets go through HTTP proxies only; "
                   << "connecting directly";
      proxy_.reset();
    }
  }
  resolver_.async_resolve(
      connectTo,
      std::to_string(port),
      [self = shared_from_this()](
          boost::system::error_code ec,
          const boost::asio::ip::tcp::resolver::results_type& results) {
        if (self->isClosing_) {
          return;
        }
        if (ec) {
          self->failed("Failed to resolve host: " + ec.message());
          return;
        }
        self->withSocket([&](auto& socket) {
          boost::asio::async_connect(
              boost::beast::get_lowest_layer(socket),
              results,
              [self](boost::system::error_code connectError, const auto&) {
                if (self->isClosing_) {
                  return;
                }
                if (connectError) {
                  self->failed("Failed to connect: " + connectError.message());
                  return;
                }
                if (self->proxy_) {
                  self->tunnel();
                } else {
                  self->connected();
                }
              });
        });
      });
}

std::string WebSocketClient::Impl::authority() const {
  const int port = uri_->port() != 0 ? uri_->port()
      : uri_->scheme() == "wss"      ? 443
                                     : 80;
  return uri_->host() + ":" + std::to_string(port);
}

// Asks the proxy for a connection to the server.
void WebSocketClient::Impl::tunnel() {
  auto request = std::make_shared<std::string>(
      "CONNECT " + authority() + " HTTP/1.1\r\nHost: " + authority() + "\r\n");
  if (!proxy_->username().empty()) {
    const auto login = proxy_->username() + ":" + proxy_->password();
    std::string encoded(
        boost::beast::detail::base64::encoded_size(login.size()), '\0');
    encoded.resize(
        boost::beast::detail::base64::encode(
            encoded.data(), login.data(), login.size()));
    *request += "Proxy-Authorization: Basic " + encoded + "\r\n";
  }
  *request += "\r\n";
  withSocket([&, self = shared_from_this()](auto& socket) {
    auto& stream = boost::beast::get_lowest_layer(socket);
    boost::asio::async_write(
        stream,
        boost::asio::buffer(*request),
        [self, request, &stream](
            boost::system::error_code writeError, std::size_t /*size*/) {
          if (self->isClosing_) {
            return;
          }
          if (writeError) {
            self->failed("The proxy hung up: " + writeError.message());
            return;
          }
          self->proxyResponse_.emplace();
          self->proxyResponse_->skip(true);
          boost::beast::http::async_read_header(
              stream,
              self->buffer_,
              *self->proxyResponse_,
              [self](
                  boost::system::error_code readError, std::size_t /*size*/) {
                if (self->isClosing_) {
                  return;
                }
                if (readError) {
                  self->failed("The proxy hung up: " + readError.message());
                  return;
                }
                const auto status = self->proxyResponse_->get().result_int();
                if (status < 200 || status > 299) {
                  self->failed(
                      "The proxy refused the connection: " +
                      std::to_string(status));
                  return;
                }
                self->buffer_.consume(self->buffer_.size());
                self->connected();
              });
        });
  });
}

void WebSocketClient::Impl::connected() {
  if (!std::holds_alternative<TlsWebSocket>(*ws_)) {
    handshake();
    return;
  }
  std::get<TlsWebSocket>(*ws_).next_layer().async_handshake(
      boost::asio::ssl::stream_base::client,
      [self = shared_from_this()](boost::system::error_code ec) {
        if (self->isClosing_) {
          return;
        }
        if (ec) {
          self->failed("TLS handshake failed: " + ec.message());
          return;
        }
        self->handshake();
      });
}

void WebSocketClient::Impl::handshake() {
  // https://datatracker.ietf.org/doc/html/rfc6455#section-3: the resource name
  // is the path, or "/" without one, and the query.
  const auto resourceName = (uri_->path().empty() ? "/" : uri_->path()) +
      (uri_->query().empty() ? "" : "?" + uri_->query());
  const auto host = uri_->port() == 0
      ? uri_->host()
      : uri_->host() + ":" + std::to_string(uri_->port());
  withSocket([&, self = shared_from_this()](auto& socket) {
    socket.set_option(boost::beast::websocket::stream_base::decorator(
        [self](boost::beast::websocket::request_type& request) {
          for (const auto& [name, value] : self->headers_) {
            request.set(name, value);
          }
          std::string protocols;
          for (const auto& protocol : self->protocols_) {
            protocols += (protocols.empty() ? "" : ", ") + protocol;
          }
          if (!protocols.empty()) {
            request.set(
                boost::beast::http::field::sec_websocket_protocol, protocols);
          }
        }));
    socket.async_handshake(
        response_,
        host,
        resourceName,
        [self](boost::system::error_code ec) { self->opened(ec); });
  });
}

void WebSocketClient::Impl::opened(boost::system::error_code ec) {
  if (isClosing_) {
    return;
  }
  if (ec) {
    failed("Failed to handshake: " + ec.message());
    return;
  }
  isOpen_ = true;
  deadline_.cancel();
  const auto chosen =
      response_[boost::beast::http::field::sec_websocket_protocol];
  protocol_ = std::string(chosen.data(), chosen.size());
  notify(onConnectCallback_, true, std::string("Connected"));
  listen();
  write();
}

void WebSocketClient::Impl::failed(const std::string& error) {
  if (isClosing_) {
    return;
  }
  isClosing_ = true;
  LOG(WARNING) << "WebSocket " << (uri_ ? uri_->host() : "")
               << " did not connect: " << error;
  shutDown();
  notify(onConnectCallback_, false, error);
}

void WebSocketClient::Impl::listen() {
  withSocket([self = shared_from_this()](auto& socket) {
    socket.async_read(
        self->buffer_,
        [self, &socket](boost::beast::error_code ec, std::size_t /*size*/) {
          if (ec) {
            if (ec == boost::beast::websocket::error::closed) {
              const auto& reason = socket.reason();
              self->closed(
                  static_cast<uint16_t>(reason.code),
                  std::string(reason.reason.data(), reason.reason.size()));
            } else if (!self->isClosing_) {
              LOG(ERROR) << "Error reading from websocket: " << ec.message();
              self->closed(1006, ec.message());
            }
            return;
          }
          const std::string message =
              boost::beast::buffers_to_string(self->buffer_.data());
          const bool isBinary = !socket.got_text();
          self->buffer_.consume(self->buffer_.size());
          if (!self->isClosing_) {
            self->notify(self->onMessageCallback_, message);
            self->notify(self->onMessageFrameCallback_, message, isBinary);
          }
          self->listen();
        });
  });
}

void WebSocketClient::Impl::write() {
  // Beast allows one write in flight per stream.
  if (!isOpen_ || isClosed_ || isWriting_) {
    return;
  }
  if (messagesOut_.empty()) {
    if (isClosing_) {
      sendClose();
    }
    return;
  }
  isWriting_ = true;
  const auto message = messagesOut_.front();
  messagesOut_.pop_front();
  withSocket([self = shared_from_this(), message](auto& socket) {
    socket.binary(message->binary);
    socket.async_write(
        boost::asio::buffer(message->data),
        [self, message](boost::beast::error_code ec, std::size_t /*size*/) {
          self->isWriting_ = false;
          if (ec) {
            if (!self->isClosing_) {
              LOG(ERROR) << "Error writing to websocket: " << ec.message();
            }
            self->closed(1006, ec.message());
            return;
          }
          self->write();
        });
  });
}

void WebSocketClient::Impl::startClose(
    uint16_t code,
    const std::string& reason) {
  if (isClosing_) {
    return;
  }
  isClosing_ = true;
  closeCode_ = code;
  closeReason_ = reason;
  if (!isOpen_) {
    closed(1006, reason);
    return;
  }
  deadline_.expires_after(kCloseTimeout);
  deadline_.async_wait([weak = weak_from_this()](boost::system::error_code ec) {
    if (auto self = weak.lock(); self && !ec) {
      self->closed(1006, "The server did not answer the close");
    }
  });
  // What was sent before the close goes first.
  if (!isWriting_) {
    write();
  }
}

void WebSocketClient::Impl::sendClose() {
  boost::beast::websocket::close_reason reason;
  reason.code = static_cast<boost::beast::websocket::close_code>(closeCode_);
  // The protocol allows 123 bytes, of whole characters.
  size_t length = std::min<size_t>(closeReason_.size(), 123);
  while (length < closeReason_.size() && length > 0 &&
         (closeReason_[length] & 0xC0) == 0x80) {
    --length;
  }
  reason.reason = closeReason_.substr(0, length);
  withSocket([self = shared_from_this(), &reason](auto& socket) {
    socket.async_close(reason, [self](boost::beast::error_code ec) {
      self->closed(ec ? 1006 : self->closeCode_, self->closeReason_);
    });
  });
}

void WebSocketClient::Impl::closed(uint16_t code, const std::string& reason) {
  if (isClosed_) {
    return;
  }
  isClosing_ = true;
  shutDown();
  notify(onClosedFrameCallback_, code, reason);
  notify(onClosedCallback_, reason);
}

// Ends what is pending, after which the I/O thread has nothing left to run.
void WebSocketClient::Impl::shutDown() {
  isClosed_ = true;
  deadline_.cancel();
  resolver_.cancel();
  if (ws_) {
    withSocket([](auto& socket) {
      boost::system::error_code ignored;
      boost::beast::get_lowest_layer(socket).close(ignored);
    });
  }
  messagesOut_.clear();
}

WebSocketClientFactory getWebSocketClientFactory() {
  return []() { return std::make_unique<WebSocketClient>(); };
}

} // namespace facebook::react
