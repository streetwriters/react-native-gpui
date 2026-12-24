/*
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

#pragma once

#include <react/cxxstableapi/PrivateGuard.h>

#include <string>
#include <unordered_set>

namespace facebook::react {

inline const std::unordered_set<std::string> &getDirectManipulationAllowlist()
{
  /**
   * The styles GpuiMountingManager::synchronouslyUpdateViewOnUIThread draws
   * without a commit. Upstream's list has the ones iOS and Android can; a style
   * left out is animated through commits, as `width` is.
   */
  static const std::unordered_set<std::string> DIRECT_MANIPULATION_STYLES{
      "backgroundColor",
      "color",
      "opacity",
      "filter",
      "transform",
      /* legacy android transform properties */
      "scaleX",
      "scaleY",
      "translateX",
      "translateY",
  };
  return DIRECT_MANIPULATION_STYLES;
}
} // namespace facebook::react
