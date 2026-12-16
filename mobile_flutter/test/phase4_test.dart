import "dart:io";
import "dart:typed_data";

import "package:bluewaste_mobile_flutter/src/features/reports/data/photo_upload.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/tflite_service.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/domain/report_location.dart";
import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;

void main() {
  test("accepts fresh GPS fixes within the grouping radius", () {
    final now = DateTime.utc(2026, 12, 15);
    expect(usableReportFix(50, now, now), isTrue);
    for (final accuracy in [0.0, 51.0, double.nan, double.infinity]) {
      expect(usableReportFix(accuracy, now, now), isFalse);
    }
    expect(
      usableReportFix(5, now.subtract(const Duration(seconds: 31)), now),
      isFalse,
    );
    expect(
      usableReportFix(5, now.add(const Duration(minutes: 1)), now),
      isFalse,
    );
  });

  test(
    "accepts both bundled tensor layouts and rejects unsupported output",
    () {
      expect(supportsWasteModel([1, 3, 640, 640], [1, 17, 8400]), isTrue);
      expect(supportsWasteModel([1, 640, 640, 3], [1, 84, 8400]), isTrue);
      expect(supportsWasteModel([1, 640, 640, 3], [1, 8400, 17]), isFalse);
      expect(supportsWasteModel([1, 3, 320, 320], [1, 17, 8400]), isFalse);
    },
  );

  test(
    "tensor input preserves RGB order in planar and interleaved layouts",
    () {
      final source = img.Image(width: 1, height: 1)
        ..setPixelRgb(0, 0, 255, 128, 0);
      final bytes = img.encodePng(source);
      final planar = prepareWasteInput((bytes, false));
      final packed = prepareWasteInput((bytes, true));
      expect(planar.length, 3 * 640 * 640);
      for (var c = 0; c < 3; c++) {
        expect(planar[c * 640 * 640], packed[c]);
        expect(packed[c], closeTo([1.0, 128 / 255, 0.0][c], 0.00001));
      }
      expect(
        () => prepareWasteInput((Uint8List(20), false)),
        throwsFormatException,
      );
    },
  );

  test("compresses large JPEGs even below the upload ceiling", () async {
    final dir = await Directory.systemTemp.createTemp("bluewaste-photo-");
    addTearDown(() => dir.delete(recursive: true));
    final photo = await File(
      "${dir.path}/photo.jpg",
    ).writeAsBytes(img.encodeJpg(img.Image(width: 16, height: 16)));
    await photo.writeAsBytes(Uint8List(1024 * 1024), mode: FileMode.append);
    final upload = await prepareUploadPhoto(photo.path);
    expect(upload.length, lessThan(1024 * 1024));
  });
}
