import "dart:io";
import "dart:math";

import "package:flutter/foundation.dart";
import "package:flutter/services.dart";
import "package:image/image.dart" as img;
import "package:tflite_flutter/tflite_flutter.dart";

import "detect_service.dart";
import "photo_upload.dart";
import "../domain/report_models.dart";

// Custom marine debris classes from the bundled YOLO26s detector.
// 0: box_shaped_case, 1: buoy, 2: fishing_net, 3: fragment, 4: other_bottle,
// 5: other_container, 6: other_fishing_gear, 7: other_string, 8: others,
// 9: pet_bottle, 10: plastic_bag, 11: rope, 12: styrene_foam.
const int _numCustomWasteClasses = 13;

const Map<int, String> _customClassIdToWasteCategory = {
  0: "other",          // box_shaped_case
  1: "other",          // buoy
  2: "fishing_net",    // fishing_net
  3: "other",          // fragment
  4: "plastic_bottle", // other_bottle
  5: "other",          // other_container
  6: "fishing_net",    // other_fishing_gear
  7: "rope",           // other_string
  8: "other",          // others
  9: "plastic_bottle", // pet_bottle
  10: "plastic_bag",   // plastic_bag
  11: "rope",          // rope
  12: "styrofoam",     // styrene_foam
};

const Map<int, String> _customClassIdToLabel = {
  0: "Case Debris",
  1: "Buoy Debris",
  2: "Fishing Net",
  3: "Debris Fragment",
  4: "Plastic Bottle",
  5: "Waste Container",
  6: "Fishing Gear Debris",
  7: "String Debris",
  8: "Marine Debris",
  9: "PET Plastic Bottle",
  10: "Plastic Bag",
  11: "Rope",
  12: "Styrofoam",
};

// ── COCO fallback mapping (if standard yolov8n.tflite is loaded) ────────────
const Map<int, String> _cocoIdToWasteCategory = {
  39: "plastic_bottle",  // bottle
  41: "cup",             // cup
  45: "bowl",            // bowl
  40: "glass",           // wine glass
  75: "glass",           // vase
  73: "paper",           // book
  46: "organic",         // banana
  47: "organic",         // apple
  48: "organic",         // sandwich
  49: "organic",         // orange
  53: "other",           // pizza
  54: "other",           // donut
  26: "other",           // handbag
  28: "other",           // suitcase
};

// Minimum confidence for an object to be counted as waste (0-1). This is an
// internal filter only; severity is based on how many items are detected.
const double _confThreshold = 0.30;

// NMS IoU threshold.
const double _nmsIouThreshold = 0.45;

// Input image size expected by the YOLO TFLite model.
const int _inputSize = 640;

// ── Box helper ───────────────────────────────────────────────────────────────
class _Box {
  _Box({
    required this.x1,
    required this.y1,
    required this.x2,
    required this.y2,
    required this.confidence,
    required this.classId,
  });

  final double x1, y1, x2, y2;
  final double confidence;
  final int classId;

  double get area => max(0, x2 - x1) * max(0, y2 - y1);

  double iou(_Box other) {
    final ix1 = max(x1, other.x1);
    final iy1 = max(y1, other.y1);
    final ix2 = min(x2, other.x2);
    final iy2 = min(y2, other.y2);
    final inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1);
    final union = area + other.area - inter;
    return union > 0 ? inter / union : 0;
  }
}

// ── TFLite service ────────────────────────────────────────────────────────────
bool supportsWasteModel(List<int> input, List<int> output) {
  return (listEquals(input, [1, 3, _inputSize, _inputSize]) ||
          listEquals(input, [1, _inputSize, _inputSize, 3])) &&
      output.length == 3 && output[0] == 1 &&
      const [4 + _numCustomWasteClasses, 49, 84].contains(output[1]) &&
      output[2] == 8400;
}

Float32List prepareWasteInput((Uint8List, bool) photo) {
  final decoded = decodePhoto(photo.$1);
  if (decoded == null) throw const FormatException("Invalid photo");
  final resized = img.copyResize(decoded, width: _inputSize, height: _inputSize);
  const pixels = _inputSize * _inputSize;
  final input = Float32List(3 * pixels);
  final stride = photo.$2 ? 1 : pixels;
  var index = 0;
  for (final pixel in resized) {
    final offset = photo.$2 ? index * 3 : index;
    input[offset] = pixel.rNormalized.toDouble();
    input[offset + stride] = pixel.gNormalized.toDouble();
    input[offset + 2 * stride] = pixel.bNormalized.toDouble();
    index++;
  }
  return input;
}

// Flat inputs have no usable scene detail. Preserve the photo for a retry
// instead of letting an empty model output classify it as spam.
bool hasWastePhotoDetail(Float32List input, bool interleaved) {
  const pixels = _inputSize * _inputSize;
  final stride = interleaved ? 1 : pixels;
  for (var channel = 0; channel < 3; channel++) {
    final start = channel * stride;
    var low = input[start];
    var high = low;
    for (var i = 1; i < pixels; i++) {
      final value = input[start + (interleaved ? i * 3 : i)];
      if (value < low) low = value;
      if (value > high) high = value;
      if (high - low > 2.01 / 255) return true;
    }
  }
  return false;
}

// Use the same two-pixel luminance differences as web assessPhoto.
// These are hints only. Neither result should block a submission.
String? wastePhotoQuality(Float32List input, bool interleaved) {
  const pixels = _inputSize * _inputSize;
  double luma(int p) {
    final i = interleaved ? p * 3 : p;
    final stride = interleaved ? 1 : pixels;
    return (77 * input[i] + 150 * input[i + stride] +
            29 * input[i + 2 * stride]) * 255 / 256;
  }

  double light = 0, edges = 0;
  int samples = 0;
  for (var y = 2; y < _inputSize - 2; y += 4) {
    for (var x = 2; x < _inputSize - 2; x += 4) {
      final p = y * _inputSize + x;
      final center = luma(p);
      final delta = 4 * center - luma(p - 2) - luma(p + 2) -
          luma(p - 2 * _inputSize) - luma(p + 2 * _inputSize);
      light += center;
      edges += delta * delta;
      samples++;
    }
  }
  if (light < 42 * samples) return "dark";
  return edges < 36 * samples ? "soft" : null;
}

class TFLiteService {
  TFLiteService._();

  static TFLiteService? _instance;
  static TFLiteService get instance {
    _instance ??= TFLiteService._();
    return _instance!;
  }

  Interpreter? _interpreter;
  bool _isInitialized = false;

  // Cached tensor shapes resolved after model load
  bool _isNHWC = true;
  int _numPreds = 8400;
  Future<void>? _loading;
  bool _isCustomModel = true;

  /// Loads the TFLite model from assets. Prefers custom best.tflite, falls back to yolov8n.tflite.
  Future<void> initialize() {
    if (_isInitialized) return Future.value();
    return _loading ??= _load().whenComplete(() => _loading = null);
  }

  Future<void> _load() async {
    try {
      ByteData modelData;
      try {
        modelData = await rootBundle.load("assets/models/best.tflite");
        _isCustomModel = true;
      } catch (_) {
        modelData = await rootBundle.load("assets/models/yolov8n.tflite");
        _isCustomModel = false;
      }

      final buffer = modelData.buffer.asUint8List(
        modelData.offsetInBytes,
        modelData.lengthInBytes,
      );
      _interpreter = Interpreter.fromBuffer(buffer);

      final input = _interpreter!.getInputTensor(0);
      final output = _interpreter!.getOutputTensor(0);
      if (input.type != TensorType.float32 || output.type != TensorType.float32 ||
          !supportsWasteModel(input.shape, output.shape)) {
        throw const FormatException("Unsupported waste model tensors");
      }
      _isNHWC = input.shape[3] == 3;
      _numPreds = output.shape[2];
      _isCustomModel = output.shape[1] != 84;
      _isInitialized = true;
    } catch (_) {
      _interpreter?.close();
      _interpreter = null;
      throw Exception("Failed to load TFLite model");
    }
  }

  Future<DetectResult> runInference(File imageFile) async {
    await initialize();
    final bytes = await readPhoto(imageFile);
    final input = await compute(prepareWasteInput, (bytes, _isNHWC));
    if (!hasWastePhotoDetail(input, _isNHWC)) {
      throw DetectServerException("No visible detail. Retake the photo in better light.");
    }
    final interpreter = _interpreter!;
    // Avoid nested Dart lists and copying unused segmentation mask outputs.
    interpreter.runInference([input.buffer]);
    final output = Float32List.sublistView(interpreter.getOutputTensor(0).data);
    // Consume this native view synchronously before the next invocation.
    final boxes = _decodeBoxes(output);
    return _buildDetectResult(_nms(boxes), wastePhotoQuality(input, _isNHWC));
  }

  // ── Decode raw YOLO output tensor ─────────────────────────────────────────

  List<_Box> _decodeBoxes(Float32List output) {
    final boxes = <_Box>[];
    final classCount = _isCustomModel ? _numCustomWasteClasses : 80;

    for (int i = 0; i < _numPreds; i++) {
      final cx = output[i];
      final cy = output[_numPreds + i];
      final w = output[2 * _numPreds + i];
      final h = output[3 * _numPreds + i];

      double bestConf = 0;
      int bestClass = -1;
      for (int c = 4; c < 4 + classCount; c++) {
        final score = output[c * _numPreds + i];
        if (!score.isFinite || score < 0 || score > 1) {
          throw const FormatException("Invalid detection confidence");
        }
        if (score > bestConf) {
          bestConf = score;
          bestClass = c - 4;
        }
      }

      if (bestConf < _confThreshold || bestClass < 0) continue;

      if (!cx.isFinite || !cy.isFinite || !w.isFinite || !h.isFinite || w <= 0 || h <= 0) {
        throw const FormatException("Invalid detection coordinates");
      }
      boxes.add(_Box(
        x1: cx - w / 2,
        y1: cy - h / 2,
        x2: cx + w / 2,
        y2: cy + h / 2,
        confidence: bestConf,
        classId: bestClass,
      ));
    }
    return boxes;
  }

  // ── Non-Maximum Suppression ────────────────────────────────────────────────

  List<_Box> _nms(List<_Box> boxes) {
    final sorted = List<_Box>.from(boxes)
      ..sort((a, b) => b.confidence.compareTo(a.confidence));

    final suppressed = List.filled(sorted.length, false);
    final kept = <_Box>[];

    for (int i = 0; i < sorted.length; i++) {
      if (suppressed[i]) continue;
      kept.add(sorted[i]);
      for (int j = i + 1; j < sorted.length; j++) {
        if (!suppressed[j] && sorted[i].iou(sorted[j]) > _nmsIouThreshold) {
          suppressed[j] = true;
        }
      }
    }
    return kept;
  }

  // ── Build DetectResult from NMS-filtered boxes ─────────────────────────────

  DetectResult _buildDetectResult(List<_Box> boxes, String? quality) {
    if (boxes.isEmpty) {
      return DetectResult(
        photoQuality: quality,
        hasWaste: false,
        message: "No objects detected in the photo.",
        wasteCount: 0,
        severity: WasteSeverity.spam,
        layer1Passed: true,
        categories: [],
        labels: [],
        allLabels: [],
        spamReason: "No visible waste or pollution detected in the submitted image.",
      );
    }

    // Filter to waste-related detections
    final wasteBoxes = _isCustomModel
        ? boxes.where((b) => _customClassIdToWasteCategory.containsKey(b.classId)).toList()
        : boxes.where((b) => _cocoIdToWasteCategory.containsKey(b.classId)).toList();

    if (wasteBoxes.isEmpty) {
      return DetectResult(
        photoQuality: quality,
        hasWaste: false,
        message: "No waste-related objects detected.",
        wasteCount: 0,
        severity: WasteSeverity.spam,
        layer1Passed: true,
        categories: [],
        labels: [],
        allLabels: [],
        spamReason: "No visible waste or pollution detected in the submitted image.",
      );
    }

    final categorySet = <String>{};
    final labelCounts = <String, int>{};

    for (final b in wasteBoxes) {
      final cat = _isCustomModel
          ? _customClassIdToWasteCategory[b.classId]
          : _cocoIdToWasteCategory[b.classId];
      if (cat != null) {
        categorySet.add(cat);
        final labelText = _isCustomModel
            ? (_customClassIdToLabel[b.classId] ?? wasteCategoryLabels[cat] ?? cat.replaceAll("_", " "))
            : (wasteCategoryLabels[cat] ?? cat.replaceAll("_", " "));
        labelCounts[labelText] = (labelCounts[labelText] ?? 0) + 1;
      }
    }

    // Severity is based on the total number of waste items detected.
    final wasteCount = labelCounts.values.fold<int>(0, (sum, n) => sum + n);
    final categories = categorySet.toList();
    final severity = WasteSeverity.fromWasteCount(wasteCount);
    final labels = labelCounts.entries
        .map((e) => WasteLabel(label: e.key, count: e.value))
        .toList()
      ..sort((a, b) => b.count.compareTo(a.count));

    final hasWaste = severity != WasteSeverity.spam;
    final message = severity.summary(hasWaste);

    return DetectResult(
      photoQuality: quality,
      hasWaste: hasWaste,
      message: message,
      wasteCount: hasWaste ? wasteCount : 0,
      severity: severity,
      layer1Passed: true,
      categories: hasWaste ? categories : const [],
      labels: hasWaste ? labels : const [],
      allLabels: hasWaste ? labels : const [],
      spamReason: hasWaste ? null : "Photo did not meet the minimum waste severity.",
      reason: message,
    );
  }

  void dispose() {
    _interpreter?.close();
    _interpreter = null;
    _isInitialized = false;
    _instance = null;
  }
}
