"""Read-only preflight for independently labelled BlueWaste photos."""
import argparse
from collections import Counter
import csv
import hashlib
from pathlib import Path
import re

from PIL import Image

SPLITS = ("train", "val", "test")
FIELDS = ["image_id", "scene_id", "split", "approved", "condition", "item_count"]


def check_labels(path):
    lines = path.read_text(encoding="utf8").splitlines()
    boxes = set()
    for line in lines:
        if not line.strip():
            continue
        label, x, y, w, h = line.split()
        if not label.isdecimal() or not 0 <= int(label) < 13:
            raise ValueError(f"Unknown class in {path.name}")
        x, y, w, h = map(float, (x, y, w, h))
        if not (0 < w <= 1 and 0 < h <= 1 and w/2 <= x <= 1-w/2 and h/2 <= y <= 1-h/2):
            raise ValueError(f"Invalid bounding box in {path.name}")
        box = (int(label), x, y, w, h)
        if box in boxes:
            raise ValueError(f"Duplicate box in {path.name}")
        boxes.add(box)
    return len(boxes)


def validate(root):
    root = root.resolve(strict=True)
    ids, photos, scenes, expected = set(), set(), {}, set()
    counts = Counter()
    with (root / "manifest.csv").open(encoding="utf-8-sig", newline="") as f:
        rows = csv.DictReader(f)
        if rows.fieldnames != FIELDS:
            raise ValueError("Unexpected manifest columns")
        for row in rows:
            key, scene, split = row["image_id"], row["scene_id"], row["split"]
            if not all(re.fullmatch(r"[a-z0-9_-]{1,64}", v or "") for v in (key, scene)):
                raise ValueError("Use anonymous lowercase image and scene IDs")
            if row["approved"] != "yes" or split not in SPLITS:
                raise ValueError(f"Missing approval or invalid split for {key}")
            if row["condition"] not in ("normal", "dark", "blur", "dark_blur"):
                raise ValueError(f"Invalid condition for {key}")
            if key in ids or scenes.setdefault(scene, split) != split:
                raise ValueError(f"Duplicate ID or scene crosses splits at {key}")
            ids.add(key)
            image = root / "images" / split / (key + ".jpg")
            label = root / "labels" / split / (key + ".txt")
            for path in (image, label):
                if path.resolve(strict=True) != path or not path.is_file():
                    raise ValueError(f"Invalid file for {key}")
                expected.add(path)
            with Image.open(image) as photo:
                if photo.format != "JPEG" or photo.getexif():
                    raise ValueError(f"Expected a JPEG stripped of EXIF for {key}")
                digest = hashlib.sha256(photo.convert("RGB").tobytes()).digest()
            if digest in photos:
                raise ValueError(f"Duplicate photo at {key}")
            photos.add(digest)
            total = check_labels(label)
            if str(total) != row["item_count"]:
                raise ValueError(f"Check the annotation count for {key}")
            counts[split, "clean" if total == 0 else "litter"] += 1
    if not ids:
        raise ValueError("No approved photos to evaluate")
    for folder in ("images", "labels"):
        for path in (root / folder).rglob("*"):
            if path.is_symlink() or (path.is_file() and path not in expected):
                raise ValueError("Unexpected file in dataset. Check the manifest.")
    for split in SPLITS:
        if not (counts[split, "clean"] and counts[split, "litter"]):
            raise ValueError(f"Include both clean and litter scenes in {split}")
    return counts


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    for (split, group), count in sorted(validate(parser.parse_args().directory).items()):
        print(split, group, count)
