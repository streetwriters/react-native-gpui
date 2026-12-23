/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

#pragma once

#include <react/http/IWebSocketClient.h>
#include <memory>
#include <string>

namespace facebook::react {

class WebSocketClient : public IWebSocketClient {
 public:
  WebSocketClient() noexcept;
  ~WebSocketClient() override;
  WebSocketClient(WebSocketClient &other) = delete;
  WebSocketClient &operator=(WebSocketClient &other) = delete;
  WebSocketClient(WebSocketClient &&other) = delete;
  WebSocketClient &operator=(WebSocketClient &&other) = delete;

  void setOnClosedCallback(OnClosedCallback &&callback) noexcept override;

  void setOnMessageCallback(OnMessageCallback &&callback) noexcept override;
  void setOnMessageFrameCallback(OnMessageFrameCallback &&callback) noexcept override;
  void setOnClosedFrameCallback(OnClosedFrameCallback &&callback) noexcept override;

  void setHandshake(
      std::vector<std::pair<std::string, std::string>> headers,
      std::vector<std::string> protocols) override;
  std::string protocol() const override;

  void connect(const std::string &url, OnConnectCallback &&onConnectCallback = nullptr) override;

  void close(const std::string &reason) override;
  void close(uint16_t code, const std::string &reason) override;

  void send(const std::string &message) override;
  void sendBinary(const std::string &bytes) override;

  void ping() override;

 private:
  struct Impl;

  // Shared with the I/O thread, which can outlive the client by the time a
  // connection takes to close.
  const std::shared_ptr<Impl> impl_;
};

} // namespace facebook::react
