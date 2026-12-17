import 'dart:io';

import 'package:bluewaste_mobile_flutter/src/features/reports/data/photo_upload.dart';
import 'package:bluewaste_mobile_flutter/src/features/reports/data/tflite_service.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  final enabled = Platform.environment['PHASE6C_INPUTS'] == '1';
  test(
    'export local benchmark inputs through the Flutter decoder',
    () async {
      final images = Directory('../out/phase6c/images');
      final inputs = Directory('../out/phase6c/inputs');
      await inputs.create();
      final files = images.listSync().whereType<File>().where(
        (file) => RegExp(r'^\d+\.jpg$').hasMatch(file.uri.pathSegments.last),
      );
      expect(files, isNotEmpty);
      for (final file in files) {
        final id = file.uri.pathSegments.last.split('.').first;
        final input = prepareWasteInput((await readPhoto(file), false));
        expect(hasWastePhotoDetail(input, false), isTrue, reason: id);
        final output = File('${inputs.path}/$id.f32');
        await output.create(exclusive: true);
        await output.writeAsBytes(input.buffer.asUint8List());
      }
    },
    skip: !enabled,
    timeout: const Timeout(Duration(minutes: 15)),
  );
}
