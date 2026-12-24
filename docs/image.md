---
id: image
title: Image
---

Upstream props work as documented in the [React Native Image reference](https://reactnative.dev/docs/0.89/image). This page lists only what desktop adds or changes.

## Desktop props

None. This page has no props of its own on desktop.

## Differences

- Props of the mobile image pipelines have no effect: `fadeDuration`, `resizeMethod`, `progressiveRenderingEnabled` and `capInsets`.
- The `headers` of a source are sent with its request. An image that needs them is decoded at full size.
- With several sources, or a `srcSet`, the one closest to the size and density it is shown at is loaded.
- Up to 64 MB of images no view shows are kept in memory, so going back to a screen shows them at once. The rest are released, and all of them are when the system runs low on memory.
- Remote images are kept on disk, up to 256 MB, for as long as the `Cache-Control` header of their response allows. After that the server is asked whether they changed (`ETag`, `Last-Modified`), and an image whose server cannot be reached is shown from the disk. Images requested with `headers` or sent with `Cache-Control: no-store` are not kept. The files are in `rn-gpui/<app id>/http` of the user's cache folder: `~/Library/Caches` (macOS), `%LOCALAPPDATA%` (Windows) or `$XDG_CACHE_HOME` (`~/.cache`, Linux).
- Still images of more than one megapixel are decoded at the size they are shown (layout size times the display's scale factor, per `resizeMode`) on a background thread, and only the encoded file is kept in memory after the picture is on the GPU. A 4000 x 3000 photo shown at 200 x 150 points costs about a megabyte instead of 48. The image appears when that decode finishes; `defaultSource` shows until then. The decode runs again when the image is shown larger, for instance after a resize or a change of display scale. `Image.getSize` still reports the size of the file.
- Animated images (GIF and animated WebP) and images with `tintColor`, `blurRadius` or `resizeMode="repeat"` are decoded at full size and keep their pixels in memory. Images of up to one megapixel, such as icons and thumbnails, are decoded with their view and keep their pixels too.
