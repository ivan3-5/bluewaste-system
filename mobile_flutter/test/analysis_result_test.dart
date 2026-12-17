import "dart:io";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:dio/dio.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/detect_service.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/data/tflite_service.dart";
import "package:bluewaste_mobile_flutter/src/features/reports/presentation/widgets/report_result_card.dart";

void main() {
  test("dark and soft photos get advisory hints in both tensor layouts", () {
    for (final packed in [false, true]) {
      for (final hint in ["dark", "soft", null]) {
        const size = 640 * 640;
        final frame = Float32List(size * 3);
        for (var i = 0; i < size; i++) {
          final x = i % 640;
          final value = hint == "dark" ? x / 6400 : hint == "soft" ? x / 640 : (x % 8) / 8;
          for (var c = 0; c < 3; c++) {
            frame[packed ? i * 3 + c : c * size + i] = value;
          }
        }
        expect(hasWastePhotoDetail(frame, packed), isTrue);
        expect(wastePhotoQuality(frame, packed), hint);
      }
    }
  });

  test("flat frames require a retake in either input layout", () {
    for (final packed in [false, true]) {
      final frame = Float32List(640 * 640 * 3);
      expect(hasWastePhotoDetail(frame, packed), isFalse);
      for (var i = 0; i < 640 * 640; i++) {
        frame[packed ? i * 3 : i] = 1;
      }
      expect(hasWastePhotoDetail(frame, packed), isFalse);
      frame.last = 2 / 255;
      expect(hasWastePhotoDetail(frame, packed), isFalse);
      frame.last = 1;
      expect(hasWastePhotoDetail(frame, packed), isTrue);
    }
  });

  test("explicit Gemini positives below four are ungraded, not spam", () {
    for (final count in [1, 2, 3]) {
      final result = DetectResult.fromJson({
        "provider": "gemini",
        "model": "gemini-test",
        "hasWaste": true,
        "wasteCount": count,
        "severity": "None",
        "categories": ["plastic_bottle"],
      });
      expect(result.hasWaste, isTrue);
      expect(result.isSpam, isFalse);
      expect(result.severity, WasteSeverity.ungraded);
      expect(result.severity.dbValue, isNull);
    }
  });

  test("server YOLO verdict follows severity regardless of reported count", () {
    final spam = DetectResult.fromJson({
      "provider": "yolo",
      "hasWaste": true,
      "severity": "SPAM",
      "categories": ["others"],
      "wasteCount": 2,
    });
    final graded = DetectResult.fromJson({
      "provider": "yolo",
      "hasWaste": false,
      "severity": "HIGH",
      "wasteCount": 0,
    });
    expect(spam.isSpam, isTrue);
    expect(spam.categories, isEmpty);
    expect(graded.hasWaste, isTrue);
    expect(graded.severity, WasteSeverity.high);
    expect(graded.wasteCount, 0);
  });

  test("server YOLO rejects unsupported grades", () {
    for (final severity in [null, "None", "CRITICAL", "MEDIUM", "low"]) {
      expect(
        () => DetectResult.fromJson({"provider": "yolo", "severity": severity}),
        throwsA(isA<DetectServerException>()),
      );
    }
  });

  test("server results retain the selected model and categories", () {
    final result = DetectResult.fromJson({
      "hasWaste": true,
      "model": "yolo",
      "categories": ["plastic", "glass"],
      "wasteCount": 4,
      "severity": "LOW",
      "reason": "Plastic and glass detected.",
    });
    expect(result.model, "yolo");
    expect(result.categories, ["plastic", "glass"]);
    expect(result.wasteCount, 4);
    expect(result.severity, WasteSeverity.low);
  });

  test("severity is based on the number of waste items detected", () {
    expect(WasteSeverity.fromWasteCount(0), WasteSeverity.spam);
    expect(WasteSeverity.fromWasteCount(1), WasteSeverity.spam);
    expect(WasteSeverity.fromWasteCount(3), WasteSeverity.spam);
    expect(WasteSeverity.fromWasteCount(4), WasteSeverity.low);
    expect(WasteSeverity.fromWasteCount(13), WasteSeverity.low);
    expect(WasteSeverity.fromWasteCount(14), WasteSeverity.moderate);
    expect(WasteSeverity.fromWasteCount(25), WasteSeverity.moderate);
    expect(WasteSeverity.fromWasteCount(26), WasteSeverity.high);
    expect(WasteSeverity.fromString("CRITICAL"), WasteSeverity.high);
    expect(WasteSeverity.ungraded.dbValue, isNull);
    expect(
      WasteSeverity.ungraded.summary(true),
      "Waste detected. Severity: None.",
    );
  });

  test("on-device results identify the TFLite model", () {
    const result = DetectResult(
      hasWaste: false,
      message: "No waste detected.",
      wasteCount: 0,
      severity: WasteSeverity.spam,
      layer1Passed: true,
    );
    expect(result.model, "yolo-tflite");
  });

  test("cloud mode retains the model returned by the server", () async {
    final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          expect(options.path, "/ai/analyze-report");
          final form = options.data as FormData;
          expect(form.files.single.value.contentType.toString(), "image/png");
          handler.resolve(
            Response(
              requestOptions: options,
              data: {
                "provider": "yolo",
                "model": "yolo",
                "hasWaste": false,
                "categories": <String>[],
                "severity": "SPAM",
                "wasteCount": 0,
                "reason": "No waste detected.",
              },
            ),
          );
        },
      ),
    );
    final result = await DetectService(dio: dio, useServer: true).detect(
      imageFile: File("assets/images/logo-final.png"),
      latitude: 1,
      longitude: 2,
    );
    expect(result.model, "yolo");
    expect(result.hasWaste, false);
  });

  test("cloud mode rejects incomplete responses", () async {
    final dio = Dio(BaseOptions(baseUrl: "https://example.test/api"));
    dio.interceptors.add(
      InterceptorsWrapper(
        onRequest: (options, handler) {
          handler.resolve(
            Response(
              requestOptions: options,
              data: {"provider": "yolo", "model": "yolo"},
            ),
          );
        },
      ),
    );
    expect(
      DetectService(dio: dio, useServer: true).detect(
        imageFile: File("assets/images/logo-final.png"),
        latitude: 1,
        longitude: 2,
      ),
      throwsA(isA<DetectServerException>()),
    );
  });

  testWidgets(
    "summary shows detection and severity without counts or model text",
    (tester) async {
      final result = DetectResult.fromJson({
        "hasWaste": true,
        "model": "gemini-test",
        "categories": ["plastic_bottle"],
        "wasteCount": 3,
        "severity": "High",
        "reason": "A bottle is visible.",
      });
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: ReportResultCard(result: result, onDismiss: () {}),
            ),
          ),
        ),
      );
      expect(find.text("Analysis Summary"), findsOneWidget);
      expect(result.hasWaste, isFalse);
      expect(result.isSpam, isTrue);
      expect(result.severity.dbValue, "SPAM");
      expect(result.wasteCount, 3);
      expect(find.text("Photo analysis inconclusive"), findsOneWidget);
      expect(find.text("Confidence"), findsNothing);
      expect(find.text("Waste items detected"), findsNothing);
      expect(find.text("3"), findsNothing);
      expect(find.text("Severity"), findsOneWidget);
      expect(find.text("None"), findsOneWidget);
      expect(find.text("Citizen Comment: None"), findsOneWidget);
      expect(find.text("A bottle is visible."), findsNothing);
    },
  );
}
