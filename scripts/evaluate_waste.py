"""Offline BlueWaste benchmark. Input is COCO JSON and a local directory of ID.jpg files."""
import argparse
from collections import Counter, defaultdict
import csv
import hashlib
import json
import os
from pathlib import Path
import zipfile

import numpy as np
from PIL import Image, ImageFilter, ImageOps

MODELS = Path(__file__).resolve().parents[1] / "mobile_flutter/assets/models"
# Only compare categories with an unambiguous counterpart in both vocabularies.
TACO = {
    "Other plastic bottle": "bottle", "Clear plastic bottle": "bottle",
    "Single-use carrier bag": "bag", "Garbage bag": "bag",
    "Rope & strings": "rope", "Styrofoam piece": "foam",
}
CUSTOM = {
    "other_bottle": "bottle", "pet_bottle": "bottle", "plastic_bag": "bag",
    "rope": "rope", "other_string": "rope", "styrene_foam": "foam",
}


def grade(count):
    return "HIGH" if count >= 26 else "MODERATE" if count >= 14 else "LOW" if count >= 4 else "SPAM"


def iou(a, b):
    width = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    height = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    intersection = width * height
    union = (a[2]-a[0])*(a[3]-a[1]) + (b[2]-b[0])*(b[3]-b[1]) - intersection
    return intersection / union if union > 0 else 0


def decode(output, class_aware):
    # The bundled custom export uses normalized cx,cy,w,h and 13 confidence channels.
    if output.shape != (1, 17, 8400):
        raise ValueError(f"Unexpected output {output.shape}")
    scores = output[0, 4:]
    if not np.isfinite(scores).all() or scores.min() < 0 or scores.max() > 1:
        raise ValueError("Invalid model confidence")
    maxima = scores.max(axis=0)
    kept = []
    for i in np.argsort(-maxima, kind="stable"):
        if float(maxima[i]) < .30:
            break
        label = int(scores[:, i].argmax())
        cx, cy, w, h = map(float, output[0, :4, i])
        if not np.isfinite([cx, cy, w, h]).all() or w <= 0 or h <= 0:
            raise ValueError("Invalid bounding box")
        box = (cx-w/2, cy-h/2, cx+w/2, cy+h/2)
        if not any((not class_aware or other == label) and iou(box, b) > .45 for other, b in kept):
            kept.append((label, box))
    return kept


def interpreter(filename):
    from ai_edge_litert.interpreter import Interpreter
    model = Interpreter(model_path=str(MODELS / filename), num_threads=2)
    model.allocate_tensors()
    spec = model.get_input_details()[0]

    def predict(image):
        if isinstance(image, np.ndarray):
            pixels = image
        else:
            pixels = np.asarray(image, dtype=np.float32)[None] / 255
            if spec["shape"][1] == 3:
                pixels = pixels.transpose(0, 3, 1, 2)
        model.set_tensor(spec["index"], pixels)
        model.invoke()
        return model.get_tensor(model.get_output_details()[0]["index"])
    return predict


def match(predictions, truth, names):
    remaining = dict(enumerate(truth))
    stats = Counter()
    for label, box in predictions:
        overlap, idx = max(((iou(box, b), i) for i, (_, b) in remaining.items()), default=(0, -1))
        if overlap < .50:
            continue
        expected, _ = remaining.pop(idx)
        stats["matched"] += 1
        if expected in TACO:
            stats["comparable"] += 1
            stats["correct_class"] += int(CUSTOM.get(names[str(label)]) == TACO[expected])
    stats["missed"] = len(remaining)
    stats["extra"] = len(predictions) - stats["matched"]
    return stats


def evaluate_server(annotations, images, mobile):
    """Reproduce the Gradio /analyze model calls locally, without the hosted UI."""
    os.environ["YOLO_AUTOINSTALL"] = "false"
    os.environ["YOLO_OFFLINE"] = "true"
    os.environ["ULTRALYTICS_SAFE_LOAD"] = "true"
    import torch
    from ultralytics import YOLO

    if hashlib.sha256(annotations.read_bytes()).hexdigest() != mobile["annotations_sha256"]:
        raise ValueError("The two runs must share annotations")
    torch.set_num_threads(min(4, os.cpu_count() or 1))
    root = MODELS.parents[2] / "yolo-fastapi-sample"
    paths = [root / "yolov8n.pt", root / "weights/best.pt"]
    if not all(p.is_file() for p in paths):
        raise FileNotFoundError("Both local model checkpoints are required")
    gate, detector = [YOLO(str(p)) for p in paths]
    with zipfile.ZipFile(MODELS / "best.tflite") as model:
        names = json.loads(model.read("metadata.json"))["names"]
    if names != {str(i): name for i, name in detector.names.items()}:
        raise ValueError("Server and mobile model labels differ")
    metadata = json.loads(annotations.read_text(encoding="utf8"))
    classes = {item["id"]: item["name"] for item in metadata["categories"]}
    boxes = defaultdict(list)
    for obj in metadata["annotations"]:
        boxes[obj["image_id"]].append((classes[obj["category_id"]], obj["bbox"]))
    rows = []
    for offline in mobile["results"]["stretch"]:
        with Image.open(images / f"{offline['id']}.jpg") as source:
            frame = np.asarray(ImageOps.exif_transpose(source).convert("RGB"))[:, :, ::-1].copy()
        passed = len(gate.predict(source=frame, conf=.15, device="cpu", verbose=False)[0].boxes) > 0
        # Also evaluate bypassed images to quantify the generic gate's effect.
        result = detector.predict(source=frame, conf=.30, iou=.45, device="cpu", verbose=False)[0]
        ungated = len(result.boxes)
        predictions = [(int(c), tuple(b)) for c, b in zip(
            result.boxes.cls.tolist(), result.boxes.xyxy.tolist())] if passed else []
        truth = [(name, (x, y, x+w, y+h)) for name, (x, y, w, h) in boxes[offline["id"]]]
        rows.append(dict(id=offline["id"], actual=offline["actual"], passed=passed,
                         ungated=ungated, predicted=ungated if passed else 0,
                         offline=offline["predicted"], objects=match(predictions, truth, names)))
    return {
        "checkpoints": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in paths},
        "summary": summarize(rows),
        "gated_out": sum(not row["passed"] for row in rows),
        "gate_suppressed_positives": sum(not r["passed"] and r["ungated"] >= 4 for r in rows),
        "same_grade": sum(grade(r["offline"]) == grade(r["predicted"]) for r in rows),
        "same_count": sum(r["offline"] == r["predicted"] for r in rows),
        "results": rows,
    }


def summarize(rows):
    result = Counter(dict.fromkeys(("TP", "TN", "FP", "FN", "correct_class", "comparable"), 0))
    for row in rows:
        actual, predicted = row["actual"], row["predicted"]
        result[("T" if (actual >= 4) == (predicted >= 4) else "F") + ("P" if predicted >= 4 else "N")] += 1
        result["exact_severity"] += int(grade(actual) == grade(predicted))
        result["absolute_error"] += abs(actual - predicted)
        result.update(row.get("objects", {}))
    return dict(result, images=len(rows), mae=round(result["absolute_error"] / len(rows), 3))


def write_comparison(path, mobile, server):
    """Keep per-image counts and localization errors without publishing the photos."""
    modes = {mode: {r["id"]: r for r in rows} for mode, rows in mobile["results"].items()}
    with path.open("x", encoding="utf8", newline="") as file:
        writer = csv.writer(file, lineterminator="\n")
        writer.writerow(["id", "annotated", "reference_grade", "offline", "offline_grade",
                         "server", "server_grade", "gate_passed", "ungated", "dark", "blur",
                         "letterbox", "offline_matched", "server_matched"])
        for row in sorted(server["results"], key=lambda r: r["id"]):
            key = row["id"]
            offline = modes["stretch"][key]
            writer.writerow([key, row["actual"], grade(row["actual"]), offline["predicted"],
                             grade(offline["predicted"]), row["predicted"], grade(row["predicted"]),
                             int(row["passed"]), row["ungated"], modes["dark"][key]["predicted"],
                             modes["blur"][key]["predicted"], modes["letterbox"][key]["predicted"],
                             offline["objects"].get("matched", 0), row["objects"].get("matched", 0)])


def evaluate(annotations, images, flutter_inputs=None):
    metadata = json.loads(annotations.read_text(encoding="utf8"))
    entries = {str(item["id"]): item for item in metadata["images"]}
    classes = {item["id"]: item["name"] for item in metadata["categories"]}
    boxes = defaultdict(list)
    for obj in metadata["annotations"]:
        boxes[str(obj["image_id"])].append((classes[obj["category_id"]], obj["bbox"]))
    with zipfile.ZipFile(MODELS / "best.tflite") as model:
        names = json.loads(model.read("metadata.json"))["names"]
    custom = interpreter("best.tflite")
    coco = interpreter("yolov8n.tflite")
    rows = defaultdict(list)
    for path in sorted(images.glob("*.jpg")):
        entry = entries[path.stem]
        with Image.open(path) as source:
            if source.size != (entry["width"], entry["height"]):
                raise ValueError(f"Annotation dimensions differ for {path.name}")
            # COCO boxes refer to the stored pixels, before any EXIF transform.
            image = source.convert("RGB")
        w, h = image.size
        # Dart image.copyResize uses floor(dst * srcSize / dstSize), not
        # Pillow's centered nearest-neighbour sampling.
        if flutter_inputs:
            tensor = np.fromfile(flutter_inputs / f"{path.stem}.f32", dtype="<f4").reshape(1, 3, 640, 640)
            square = Image.fromarray(np.rint(tensor[0].transpose(1, 2, 0)*255).astype(np.uint8))
        else:
            indices = np.arange(640)
            square = Image.fromarray(np.asarray(image)[np.ix_(indices*h//640, indices*w//640)])
            tensor = square
        padded = ImageOps.pad(image, (640, 640), method=Image.Resampling.BILINEAR, color=(114,)*3)
        scaled = ImageOps.contain(image, (640, 640)).size
        gate = float(coco(padded)[0, 4:].max()) >= .15
        for mode, view, pad in [
            ("stretch", tensor, False), ("letterbox", padded, True),
            ("dark", square.point(lambda x: x * .15), False),
            ("blur", square.filter(ImageFilter.GaussianBlur(5)), False),
        ]:
            width, height = scaled if pad else (640, 640)
            dx, dy = round((640-width)/2), round((640-height)/2)
            truth = [(label, ((dx+x*width/w)/640, (dy+y*height/h)/640,
                              (dx+(x+bw)*width/w)/640, (dy+(y+bh)*height/h)/640))
                     for label, (x, y, bw, bh) in boxes[path.stem]]
            detected = decode(custom(view), class_aware=pad)
            for key in ([mode, "gate_proxy"] if pad else [mode]):
                predictions = [] if key == "gate_proxy" and not gate else detected
                rows[key].append(dict(id=entry["id"], actual=len(truth), predicted=len(predictions),
                                      objects=match(predictions, truth, names)))
    if not rows:
        raise ValueError("No ID.jpg files found")
    return {"preprocessing": "flutter" if flutter_inputs else "python",
            "model_sha256": hashlib.sha256((MODELS / "best.tflite").read_bytes()).hexdigest(),
            "annotations_sha256": hashlib.sha256(annotations.read_bytes()).hexdigest(),
            "summary": {key: summarize(values) for key, values in rows.items()}, "results": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("annotations", type=Path)
    parser.add_argument("images", type=Path)
    parser.add_argument("output", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--compare-server", type=Path, metavar="MOBILE_JSON")
    mode.add_argument("--flutter-inputs", type=Path, metavar="DIRECTORY")
    parser.add_argument("--csv", type=Path, help="Write comparison rows alongside the server results")
    args = parser.parse_args()
    if args.csv and not args.compare_server:
        parser.error("--csv requires --compare-server")
    if args.compare_server:
        mobile = json.loads(args.compare_server.read_text(encoding="utf8"))
        report = evaluate_server(args.annotations, args.images, mobile)
    else:
        report = evaluate(args.annotations, args.images, args.flutter_inputs)
    with args.output.open("x", encoding="utf8") as file:
        json.dump(report, file, indent=2)
    if args.csv:
        write_comparison(args.csv, mobile, report)
    print(json.dumps(report["summary"], indent=2))
