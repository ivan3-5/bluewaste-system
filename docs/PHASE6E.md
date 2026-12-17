# Phase 6E · Waste detector calibration and retraining

**Owner — Ivan** · **Starting point — Phase 6D, commit `6efb631`, Android v1.6.0+7**
**Status — Handoff for local experiments. No candidate has been trained or approved for release.**

The goal is to catch more genuine waste reports on both Android and the server while limiting false alarms on clean scenes. Ivan owns the training runs and evidence. The release owner reviews that evidence before any production changes. A documented decision to keep the current model is a valid outcome.

## 1. Recover the training history and freeze the baseline

Start with the original notebook, dataset versions, scene IDs, label definitions, training arguments, export commands and package versions. Record missing information. If prior training overlap cannot be ruled out, collect fresh test scenes. Preserve the original checkpoints and record their SHA-256 digests alongside the run. Compare with the [Phase 6C hashes and measurements](PHASE6C.md).

| Path | Current behavior to reproduce |
| --- | --- |
| [Server analysis](../yolo-fastapi-sample/app.py) | Gradio `/analyze` first requires a generic detection from `yolov8n.pt` at 0.15. The custom YOLO26s detector in `weights/best.pt` then receives confidence 0.30 and IoU 0.45. Record gate failures separately. |
| [Flutter offline analysis](../mobile_flutter/lib/src/features/reports/data/tflite_service.dart) | `mobile_flutter/assets/models/best.tflite` runs directly at 640 × 640. Flutter filters at 0.30 and applies class-agnostic non-maximum suppression at IoU 0.45. Confirm that the custom asset loaded. |
| Reporting rule | Raw counts 0–3 fall below threshold, 4–13 are Low, 14–25 Moderate and 26+ High. A raw `SPAM` grade stays eligible for human review under [Phase 6D](PHASE6D.md). Keep these boundaries fixed. |

On the [61 public TACO photos](phase6c-results.csv), only 2/37 qualifying photos reached four detections using Flutter inputs with desktop LiteRT, and 8/37 on the local server. Every photo contained litter. These results cannot establish a Panabo baseline or a clean-scene false-positive rate. Use them as a regression check only. The [existing evaluator](../scripts/evaluate_waste.py) expects TACO annotations and bundled weights. It does not evaluate a new YOLO dataset or arbitrary candidate weights directly.

## 2. Prepare an independent Panabo dataset

- Use photos explicitly approved for training and evaluation. Keep permission records private. Remove faces, plates, location metadata and other identifiers before annotation. Keep images, labels, logs and model runs in restricted local storage. Disable external experiment uploads.
- Do not extract production reports, citizen photos, pending offline files or worker proofs. Keep production credentials out of the training environment. No migration, regrading, deletion or queue rewrite is needed.
- Aim initially for 2,000–5,000 varied photos if available. Include clean shorelines, natural debris, ordinary objects, tiny or distant waste, dense piles, different phones, dark and blurred photos. Include counts near 3/4, 13/14 and 25/26. Record coverage gaps.
- Group by physical scene before splitting roughly 70% train, 15% validation and 15% blind test. Keep bursts, crops, repeated visits to the same scene and variants together. Augment train only. Have a second reviewer verify clean scenes, ambiguous items and counts. Never use the old detector's prediction as ground truth.
- Preserve IDs 0–12 and the exact [class order](../yolo-fastapi-sample/config/waste-dataset.yaml). Agree on a written rule for fragments, overlapping items and unfamiliar materials. Resolve disputed labels before freezing the split. Any taxonomy change needs a separate client and server compatibility review.

From the repository root, prepare the ignored folder `yolo-fastapi-sample/datasets/waste-v1/`. It must contain `manifest.csv` and matching `images/<split>/<image_id>.jpg` and `labels/<split>/<image_id>.txt` files. Each of `train`, `val` and `test` needs clean and litter photos. Example rows for train only follow.

```csv
image_id,scene_id,split,approved,condition,item_count
pv001,coast_a,train,yes,normal,1
pv002,coast_b,train,yes,dark,0
```

Use anonymous IDs matching `[a-z0-9_-]{1,64}` and conditions `normal`, `dark`, `blur` or `dark_blur`. For one PET bottle, `pv001.txt` could contain `9 0.50 0.50 0.20 0.40` (class, center x, center y, width, height normalized to the image). Keep boxes fully inside the frame. `pv002.txt` is an empty file. Strip EXIF and save as JPEG.

Run each check separately in a private Python environment with Pillow installed. Stop on any failure.

```powershell
python -B -m unittest discover -s scripts -p test_check_waste_dataset.py
python -B -m unittest discover -s scripts -p test_evaluate_waste.py
python -B scripts/check_waste_dataset.py yolo-fastapi-sample/datasets/waste-v1
```

The [checker](../scripts/check_waste_dataset.py) rejects empty datasets, repeated decoded images, scene leakage, invalid labels, count mismatches and unexpected files. It cannot detect every near duplicate or verify consent. Archive the checked manifest, file hashes and split counts privately. Keep the master copy read-only. A fresh checkout does not include the private dataset.

## 3. Calibrate first, then compare training runs

Use the [project's Ultralytics pin](../yolo-fastapi-sample/requirements.txt) `8.4.208` with a compatible PyTorch environment. Record Python, CUDA, device, package versions, seed and actual batch size. Run the following examples from the repository root. Save Python snippets as private scripts under `out/phase6e/`. Choose a fresh run directory for each experiment.

Prepare a scratch copy for generated label caches. Keep the blind test files with the evaluator until the settings are locked.

```python
from pathlib import Path
from shutil import copytree
import yaml

src = Path("yolo-fastapi-sample")
run = Path("out/phase6e/run01").resolve()
run.mkdir(parents=True, exist_ok=False)
data = run / "data"
for folder in ("images", "labels"):
    for split in ("train", "val"):
        part = Path(folder) / split
        copytree(src / "datasets/waste-v1" / part, data / part)
config = yaml.safe_load((src / "config/waste-dataset.yaml").read_text(encoding="utf-8"))
config["path"] = data.as_posix()
(run / "data.yaml").write_text(yaml.safe_dump(config, sort_keys=False), encoding="utf-8")
```

1. **Baseline.** Score the unchanged server and mobile models on validation. Save raw counts before the app hides low counts. On the server, repeat with the generic gate bypassed in the experiment only. Count how many real positives the gate blocked and how many clean scenes it protected.
2. **Calibration.** Try confidence 0.20, 0.25, 0.30, 0.35 and 0.40 with other settings fixed. Compare suppression settings separately where the runtime applies them. Record missed items and duplicate boxes. Use identical images and report each path independently.
3. **Fine-tuning.** Start from the trusted custom `best.pt`. Compare with an independent run from an approved [pretrained YOLO26s detection checkpoint](https://docs.ultralytics.com/models/yolo26/). Keep splits, budget and seed identical. Start at 640 pixels and 100 epochs with early stopping. Try 960 only if small items remain a problem, and recheck at the shipped 640 input size.

Example [training and validation](https://docs.ultralytics.com/modes/train/) run for the custom checkpoint. Adjust batch size to fit the GPU. Change `weights` and `name` for the second run. Keep every result under a unique name.

```python
from pathlib import Path
from ultralytics import YOLO

if __name__ == "__main__":
    run = Path("out/phase6e/run01").resolve()
    weights = Path("yolo-fastapi-sample/weights/best.pt").resolve()
    name = "custom640"
    if not weights.is_file() or (run / name).exists():
        raise RuntimeError("Check the starting checkpoint and choose an unused run name")
    model = YOLO(str(weights))
    model.train(data=str(run / "data.yaml"), project=str(run), name=name,
                imgsz=640, epochs=100, patience=20, batch=8, seed=42, device=0)
    candidate = YOLO(str(run / name / "weights/best.pt"))
    candidate.val(data=str(run / "data.yaml"), split="val", imgsz=640,
                  project=str(run), name=name + "_val")
```

## 4. Verify the actual inference paths

Use a private copy of the selected checkpoint for [TFLite export](https://docs.ultralytics.com/modes/export/). For the [pinned exporter](https://github.com/ultralytics/ultralytics/blob/v8.4.208/ultralytics/engine/exporter.py), leave `nms` unset to request raw predictions. Explicit `nms=False` can select the end-to-end head. Check the resulting tensors, even if the export succeeds.

```python
from ultralytics import YOLO

if __name__ == "__main__":
    candidate = YOLO("out/phase6e/run01/custom640/weights/best.pt")
    print(candidate.export(format="tflite", imgsz=640, batch=1, half=False, int8=False))
```

- **Android.** Require float32 RGB input scaled to 0–1, shaped `[1,3,640,640]` or `[1,640,640,3]`. Match Flutter's resize to a square. Require float32 output `[1,17,8400]` for the 13-class detector, four center/size channels followed by 13 class scores. Reject a transposed tensor, embedded suppression or a final `[1,300,6]` detection list. Verify class IDs, box alignment and counts on known photos in a separate test build. Confirm offline inference in airplane mode on a real phone.
- **Server.** Run a fresh isolated process per checkpoint with `CUSTOM_MODEL_PATH` pointing to the intended file. Exercise `/analyze` with the gate enabled. Check the actual labels, counts and grade. Use the same unmodified photos on both paths. Record failures and retake prompts separately.
- **Integration.** Verify YOLO is selected. The [web analysis route](../web/src/app/api/ai/analyze-report/route.ts) can reuse an old result for the same image hash and `yolo` model name. Use isolated empty test databases or direct inference for comparisons. Document cache versioning before rollout while preserving old records and legacy clients. Never clear live records to force inference.

## 5. Decide on evidence from the blind test

Agree on limits before opening test labels. Lock the candidate, export, gate and thresholds. The evaluator can now copy `images/test` and `labels/test` into the matching scratch folders and run [validation with `split="test"`](https://docs.ultralytics.com/modes/val/) for object metrics. Separately replay each test image through the original and candidate Android and server paths. Standard model validation alone cannot measure the server gate, app grading or offline behavior.

Keep private per-image results keyed by anonymous ID, path and model hash. Include reference count, predicted count, gate outcome, grade, condition, errors and latency. Report numerators and denominators. Break results down by class, lighting, count band and device. Count failed inferences on qualifying scenes as misses. Flag insufficient samples and uncertainty. If further tuning follows, reserve a fresh blind set.

| Measure | Current server | Candidate server | Current Android | Candidate Android |
| --- | --- | --- | --- | --- |
| Reached 4+ / all true 4+ scenes | — | — | — | — |
| Predicted 4+ / all truly clean scenes | — | — | — | — |
| Predicted 4+ / all true 1–3 scenes | — | — | — | — |
| Exact grade / all scenes | — | — | — | — |
| Mean absolute count error | — | — | — | — |
| Failures, p95 latency and peak memory | — | — | — | — |

Attach box precision, recall, mAP@0.50, per-band confusion matrices and server–Android grade agreement. Suggested targets for discussion are ≥85% four-item recall, ≤5% clean-scene false positives, ≥80% exact grades and ≥90% cross-path agreement. These are proposed targets, not measured results. Agreement alone can hide shared misses.

**Hold the release** if either path lacks evidence of improved recall, exceeds the agreed false-positive or device budgets, materially regresses on a priority group, or fails compatibility or recovery tests. Keep the current artifacts available. Report which failure cases need more data.

## 6. Handoff and release protection

Ivan should return a private run location, source commit, training configuration, dataset version and coverage, model and export hashes, completed scorecard, failure examples cleared for review, recommended settings and a **release or hold** decision. Share only sanitized summaries in Git. Do not run `publish_model.py`, replace bundled assets or deploy as part of training.

Before any separately approved rollout, verify restorable backups of the current database, deployment configuration, model files and signed APK. Repeat [offline recovery](PHASE6A.md), [browser verification](PHASE6B.md) and [photo review](PHASE6D.md) with synthetic data. Verify that negatives stay pending without spam expiry, mixed submissions retain all photos and old clients still sync. Roll back server artifacts if needed. For Android, ship the previous working model in a higher-build signed update. Never uninstall, clear storage or force a downgrade to recover a queue.

### Parallel next step for Charls

Device testing can proceed with the current model while Ivan trains. On a dedicated Android test phone with a compatible previous build and an isolated test backend, queue a synthetic two-photo report offline. Record its ID, owner, creation time and photo hashes. Upgrade in place using the same app ID and signing key, reopen offline and compare the saved fields and bytes. Reconnect, interrupt a retry, then verify one report, two intact photos and no duplicate notification. Repeat with a pending worker proof. Record device, Android version, build numbers and results. Keep physical-device verification open until a phone is available.
