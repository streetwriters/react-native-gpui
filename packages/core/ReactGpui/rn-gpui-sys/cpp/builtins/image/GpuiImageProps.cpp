
#include <react/renderer/components/image/ImageProps.h>
#include <react/renderer/components/image/ImageShadowNode.h>

#include <folly/json.h>
#include <string>

#include "GpuiImageLoad.h"
#include "GpuiModules.h"

namespace rngpui {
namespace {

std::string imagePropsJson(
    const std::string& /*componentName*/,
    const facebook::react::ShadowView& view) {
  if (!view.props) {
    return std::string("{}");
  }
  const auto& props =
      *std::static_pointer_cast<const facebook::react::ImageProps>(view.props);
  folly::dynamic object = folly::dynamic::object;
  if (!props.sources.empty()) {
    const auto* source = &props.sources[0];
    // The shadow node picks the source that fits the size and density best.
    if (const auto state = std::dynamic_pointer_cast<
            const facebook::react::ImageShadowNode::ConcreteState>(
            view.state)) {
      const auto chosen = state->getData().getImageSource().uri;
      for (const auto& candidate : props.sources) {
        if (candidate.uri == chosen) {
          source = &candidate;
          break;
        }
      }
    }
    object["uri"] = imageRequestUri(source->uri, source->headers);
  }
  switch (props.resizeMode) {
    case facebook::react::ImageResizeMode::Contain:
      object["resizeMode"] = "contain";
      break;
    case facebook::react::ImageResizeMode::Cover:
      object["resizeMode"] = "cover";
      break;
    case facebook::react::ImageResizeMode::Center:
      object["resizeMode"] = "center";
      break;
    case facebook::react::ImageResizeMode::Repeat:
      object["resizeMode"] = "repeat";
      break;
    case facebook::react::ImageResizeMode::None:
      object["resizeMode"] = "none";
      break;
    default:
      object["resizeMode"] = "stretch";
      break;
  }
  object["tintColor"] = static_cast<double>(
      argb(props.tintColor.value_or(facebook::react::SharedColor{})));
  object["blurRadius"] = props.blurRadius;
  if (!props.defaultSource.uri.empty()) {
    object["defaultSource"] = props.defaultSource.uri;
  }
  return folly::toJson(object);
}

} // namespace

void rn_gpui_install_image_module() {
  registerComponentProps("Image", imagePropsJson);
}

} // namespace rngpui
