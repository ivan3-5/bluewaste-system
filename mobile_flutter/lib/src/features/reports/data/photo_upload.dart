import "dart:io";

import "package:dio/dio.dart";
import "package:flutter/foundation.dart";
import "package:image/image.dart" as img;

import "../../../core/network/api_exception.dart";

const _maxUploadBytes = 4 * 1024 * 1024;
const _compressionThreshold = 1024 * 1024;

Future<Uint8List> readPhoto(File file) async {
  if (await file.length() > 32 * 1024 * 1024) {
    throw ApiException("This photo is too large. Choose a photo under 32 MB.");
  }
  return file.readAsBytes();
}

// Decode one frame only, and check dimensions before allocating the pixel grid.
img.Image? decodePhoto(Uint8List bytes) {
  final decoder = img.findDecoderForData(bytes);
  final info = decoder?.startDecode(bytes);
  if (info == null || info.width * info.height > 40000000) return null;
  final image = decoder!.decodeFrame(0);
  return image == null ? null : img.bakeOrientation(image);
}

Future<MultipartFile> prepareUploadPhoto(
  String path, {
  bool allowGif = true,
}) async {
  final Uint8List bytes;
  try {
    bytes = await readPhoto(File(path));
  } on FileSystemException {
    throw ApiException(
      "The photo is no longer available. Please select it again.",
    );
  }

  final decoder = img.findDecoderForData(bytes);
  final format = switch (decoder) {
    img.JpegDecoder() => (extension: "jpg", mime: "jpeg"),
    img.PngDecoder() => (extension: "png", mime: "png"),
    img.WebPDecoder() => (extension: "webp", mime: "webp"),
    img.GifDecoder() when allowGif => (extension: "gif", mime: "gif"),
    _ => null,
  };

  Uint8List? compressed;
  final fits = format != null && bytes.length <= _maxUploadBytes;
  if (decoder != null &&
      (!fits ||
          (bytes.length > _compressionThreshold &&
              decoder is img.JpegDecoder))) {
    try {
      compressed = await compute(_resizePhoto, bytes);
    } catch (_) {
      // The picker may have returned a file that cannot be decoded.
    }
  }
  if (fits && (compressed == null || compressed.length >= bytes.length)) {
    // Stream originals on demand instead of retaining up to five files in RAM.
    return MultipartFile.fromFile(
      path,
      filename: "photo.${format.extension}",
      contentType: DioMediaType("image", format.mime),
    );
  }
  if (compressed == null || compressed.length > _maxUploadBytes) {
    throw ApiException(
      "Could not prepare this photo. Try a smaller JPG, PNG, or WEBP.",
    );
  }
  return MultipartFile.fromBytes(
    compressed,
    filename: "photo.jpg",
    contentType: DioMediaType("image", "jpeg"),
  );
}

Uint8List? _resizePhoto(Uint8List bytes) {
  final upright = decodePhoto(bytes);
  if (upright == null) return null;
  final resized = upright.width > 1600 || upright.height > 1600
      ? img.copyResize(
          upright,
          width: upright.width >= upright.height ? 1600 : null,
          height: upright.width < upright.height ? 1600 : null,
        )
      : upright;
  return img.encodeJpg(resized, quality: 82);
}
