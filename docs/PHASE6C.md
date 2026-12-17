# Phase 6C · Waste detection reliability

Local evaluation on December 17, 2026, using the models in the BlueWaste checkout at `d40f30b`. No user photos, production requests, database changes, queue migrations, training, or model replacements were involved.

## Findings

**Both paths missed most photos with four or more annotated items.** On this sample a below-threshold result is weak evidence that a location is clean. Avoid automatic dismissal of citizen submissions based solely on this result.

| Metric | Flutter input + desktop LiteRT | Local server checkpoints |
| --- | ---: | ---: |
| At least one predicted item | 35/61 | 29/61 |
| Reached four on photos with 4+ items | 2/37 (5.4%) | 8/37 (21.6%) |
| Missed the four-item threshold | 35/37 | 29/37 |
| Reached four on photos with 1–3 items | 0/24 | 1/24 |
| Exact severity | 25/61 | 26/61 |
| Mean absolute count error | 6.410 | 6.148 |
| Raw boxes after filtering | 59 | 81 |
| Matched boxes | 32/448 | 42/448 |
| Extra boxes / missed annotations | 27 / 416 | 39 / 406 |
| Correct group among comparable matches | 3/9 | 4/7 |

The paths agreed on 54 of 61 grades and 28 of 61 raw counts. In 52 cases they both fell below four. Neither produced a Moderate or High grade, even for image 1321 with 54 annotations. The server's first stage blocked 26 photos. Bypassing it would have recovered only one additional qualifying photo, ID 144. The one server overcall was ID 215 with two annotations and four predictions.

Both dark and blurred offline variants missed all 37 qualifying photos. The letterbox trial still found only two and introduced two threshold false positives. An initial approximate Python resize and decode run found one qualifying photo. The table uses the actual Flutter input tensors.

### Verification

182 backend tests, 190 web tests, 91 Flutter tests and six benchmark tests passed. Backend and web type checks, Flutter analysis and an isolated production web build passed. A parallel Flutter run encountered a Windows file lock while removing a temporary test directory after an HTTP 413 case. The full serial rerun passed. The opt-in Flutter input export ran separately for all 61 photos. The Python sample functions were checked in isolation for blank frames and severity boundaries. The per-photo CSV was cross-checked against both JSON summaries.

## How to interpret the results

The [per-photo counts](phase6c-results.csv) use the [TACO annotations](https://github.com/pedropro/TACO/blob/master/data/annotations.json) and the [pinned public image collection](https://huggingface.co/datasets/pictograph/taco/tree/bfac5b10c53ae66922a252bd00a4eacb95a43591/train). The sample has 448 annotated items in 61 photos. The four count bands contain 24, 24, 11 and 2 photos. Restricting to entries marked `CC`, sorting each band by SHA-256 of UTF-8 `bluewaste-6c:<numeric image ID>` and taking up to 24, 24, 12 and 4 photos respectively reproduces the selected IDs. The image dimensions matched the annotations.

- Reference grades apply the existing product rule to all annotated litter. Counts of 0–3 fall below the threshold (`SPAM`), 4–13 are Low, 14–25 Moderate and 26+ High. The CSV preserves counts before the app hides subthreshold detections.
- Every photo contains litter. A false positive here means predicting at least four items on a photo with one to three. The test cannot establish the false-positive rate on clean scenes. The distribution was chosen to exercise the thresholds. It cannot estimate Panabo production accuracy or the local prevalence of litter. Training overlap is unknown.
- A box matches at most one remaining annotation with intersection over union of at least 0.50. Localization ignores class. Class comparisons cover only matched boxes whose annotations map to bottles, bags, rope or foam. TACO's 60 classes and the 13 marine debris classes have limited overlap.
- Offline inference uses Flutter's actual decoder, resizing and float tensor preparation, desktop LiteRT and a Python implementation of the mobile confidence filter (0.30) and cross-class suppression (IoU 0.45). The separate letterbox trial also changes to class-aware suppression, so it cannot isolate the effect of resizing. Dark and blur variants use 15% intensity or Gaussian radius 5 on the 640 × 640 input. Neither simulates a particular phone camera.
- The local server run uses the two actual PyTorch checkpoints with the default `/analyze` settings. A COCO detection at confidence 0.15 lets the photo reach the custom detector at confidence 0.30 and IoU 0.45. The ungated column runs that detector on every photo. The optional TFLite gate proxy is excluded from server metrics. The bundled `best.onnx` is from a different model.
- No physical Android device, deployed GPU service, Gemini inference or hosted Gradio environment was tested in this benchmark.

## Local changes

The backend and web share YOLO result parsing and category grouping. Malformed counts or label arrays fail analysis. Explicit YOLO severity remains authoritative. The web analysis routes, Flutter detector and Python sample ask for a retake for essentially flat photos (per-channel range at most two levels). This check catches blank frames. A dark or blurry scene with some detail can still pass.

Flutter hides below-threshold counts and labels like the web result, removes a kite mapping from the fallback detector, and keeps positive Gemini results under four items ungraded. The sample configuration now lists all 13 model classes in order and uses the Ultralytics version tested with the local checkpoint.

## Before changing production

1. Evaluate a consented, independently annotated Panabo set with genuinely clean scenes, common non-waste objects, small and distant debris, crowded scenes, low light and blur. Keep a holdout separate from training and calibration.
2. Route uncertain negatives for review and retain the photo and pending report until a decision is confirmed. Validate recovery and retention before enabling any automated disposal based on these predictions.
3. Compare identical preprocessing and suppression settings on Android and the hosted server. Measure the gate separately. Calibrate or retrain against the agreed label set, then report per-class recall, clean-scene false positives and severity by band. Keep the current thresholds until these tradeoffs have been evaluated.

## Reproduce locally

Use a separate Python environment. The measurement used Python 3.13.6, NumPy 2.3.2, ai-edge-litert 2.4.1, torch 2.10.0+cpu, torchvision 0.25.0+cpu and ultralytics 8.4.208. Pillow and PyYAML are also required. These are local benchmark dependencies. The hosted Space has separate runtime pins.

Use the numeric IDs in the CSV. Save the source annotations as `out/phase6c/annotations.json`. For each selected entry, replace the slash in its `file_name` with an underscore to locate the JPEG in the linked collection. Place only those images under `out/phase6c/images/<id>.jpg` and check usage rights before reuse. Use fresh output paths. The exporter refuses to overwrite tensors or results.

```powershell
python -B -m unittest discover -s scripts -p test_evaluate_waste.py
$env:PHASE6C_INPUTS = '1'
Push-Location mobile_flutter
try {
  flutter test --no-pub --reporter expanded test/phase6c_inputs_test.dart
} finally {
  Pop-Location
  Remove-Item Env:PHASE6C_INPUTS
}
$q = 'out/phase6c'
python -B scripts/evaluate_waste.py "$q/annotations.json" "$q/images" "$q/mobile.json" --flutter-inputs "$q/inputs"
python -B scripts/evaluate_waste.py "$q/annotations.json" "$q/images" "$q/server.json" --compare-server "$q/mobile.json" --csv "$q/results.csv"
```

| Input | SHA-256 |
| --- | --- |
| annotations.json | `812c2e3f0d336b437f276597715de2abb08bb8a641599c45f593d233ec66457b` |
| best.tflite | `6d0e2ec08ffcd8fa9d18e661454610d5d2a3f62dd6ae1fe0a82d143eca25d0b6` |
| best.pt | `78df7ca19839e6f2d4f85e56c47ac62e48b28c3e43c6be637eb7b78eed85fad4` |
| yolov8n.pt | `f59b3d833e2ff32e194b5bb8e08d211dc7c5bdf144b90d2c8412c47ccfc83b36` |
