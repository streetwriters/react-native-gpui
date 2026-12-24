/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

#include "TaskDispatchThread.h"

#include <folly/portability/SysResource.h>
#include <folly/system/ThreadName.h>
#include <cassert>
#include <chrono>
#include <future>
#include <utility>

#ifdef ANDROID
#include <fbjni/fbjni.h>
#include <glog/logging.h>
#include <sys/syscall.h>
#endif

#ifdef _WIN32
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <timeapi.h>
#endif

namespace facebook::react {

#ifdef _WIN32
namespace {

// Windows ends a wait on a 15.6 ms tick, so one of 16 ms takes two of them.
// A 1 ms tick costs power, so it is asked for only while a short wait runs.
class PreciseWait {
 public:
  explicit PreciseWait(std::chrono::steady_clock::duration wait)
      : active_(
            wait < std::chrono::milliseconds(32) &&
            timeBeginPeriod(1) == TIMERR_NOERROR) {}
  ~PreciseWait() {
    if (active_) {
      timeEndPeriod(1);
    }
  }
  PreciseWait(const PreciseWait&) = delete;
  PreciseWait& operator=(const PreciseWait&) = delete;

 private:
  bool active_;
};

} // namespace
#endif

TaskDispatchThread::TaskDispatchThread(
    std::string_view threadName,
    int priorityOffset) noexcept
    : threadName_(threadName) {
#ifdef ANDROID
  // Attaches the thread to JVM just in case anything calls out to Java
  thread_ = std::thread([&]() {
    facebook::jni::ThreadScope::WithClassLoader([&]() {
      int result = setpriority(
          PRIO_PROCESS,
          static_cast<pid_t>(::syscall(SYS_gettid)),
          priorityOffset);

      if (result != 0) {
        LOG(INFO) << " setCurrentThreadPriority failed with pri errno: "
                  << errno;
      }

      loop();
    });
  });

#else
  thread_ = std::thread(&TaskDispatchThread::loop, this);
#endif
}

TaskDispatchThread::~TaskDispatchThread() noexcept {
  quit();

  if (thread_.joinable()) {
    thread_.join();
  }
}

bool TaskDispatchThread::isOnThread() noexcept {
  return std::this_thread::get_id() == thread_.get_id();
}

bool TaskDispatchThread::isRunning() noexcept {
  return running_;
}

void TaskDispatchThread::runAsync(
    TaskFn&& task,
    std::chrono::milliseconds delayMs) noexcept {
  std::lock_guard<std::mutex> guard(mutex_);
  if (!running_) {
    return;
  }
  auto dispatchTime = std::chrono::steady_clock::now() + delayMs;
  queue_.emplace(dispatchTime, nextSequence_++, std::move(task));
  loopCv_.notify_one();
}

void TaskDispatchThread::runSync(TaskFn&& task) noexcept {
  // Calling runSync from the dispatch thread would deadlock, as the thread
  // would wait for itself to execute the task it just queued.
  assert(!isOnThread());

  // Use shared_ptr to ensure the promise outlives both the caller and the
  // queued task. The destructor guard ensures the promise is fulfilled even
  // if the task is destroyed without executing (e.g., when quit() clears the
  // queue during shutdown).
  auto promise = std::make_shared<std::promise<void>>();
  auto guard = std::shared_ptr<void>(
      nullptr, [promise](void*) { promise->set_value(); });

  runAsync([guard = std::move(guard), task = std::move(task)]() { task(); });
  promise->get_future().wait();
}

void TaskDispatchThread::quit() noexcept {
  {
    /*
      We should hold lock even when changing atomic variable to correctly
      publish the modificatino to the waiting thread
      from: https://en.cppreference.com/w/cpp/thread/condition_variable.html
    */
    std::unique_lock<std::mutex> lock(mutex_);
    if (!running_.exchange(false)) {
      return;
    }
  }

  loopCv_.notify_one();
  if (!isOnThread()) {
    loopStoppedPromise_.get_future().wait();
  }
}

void TaskDispatchThread::loop() noexcept {
  if (!threadName_.empty()) {
    folly::setThreadName(threadName_);
  }
  while (running_) {
    std::unique_lock<std::mutex> lock(mutex_);
    loopCv_.wait(lock, [&]() { return !running_ || !queue_.empty(); });

    while (!queue_.empty()) {
      const auto dispatchTime = queue_.top().dispatchTime;
      auto now = std::chrono::steady_clock::now();

      if (running_) {
        if (dispatchTime > now) {
          // Wait until the scheduled task time, if delayed
#ifdef _WIN32
          const PreciseWait precise(dispatchTime - now);
#endif
          loopCv_.wait_until(lock, dispatchTime);
          continue;
        }
      } else {
        // Shutting down, skip all the remaining tasks
        queue_ = {};
        break;
      }

      // We should check whether the task thread is still running at this
      // point (which may not anymore be the case since the previous check)
      // Taken off the queue first: another task can become the earliest while
      // this one runs.
      auto fn = queue_.top().fn;
      queue_.pop();
      if (running_) {
        lock.unlock();
        fn();
        fn = nullptr;
        lock.lock();
      }
    }
  }

  loopStoppedPromise_.set_value();
}

} //  namespace facebook::react
