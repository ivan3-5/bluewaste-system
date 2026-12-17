import csv
from pathlib import Path
import tempfile
import unittest

from PIL import Image

from check_waste_dataset import FIELDS, SPLITS, validate


class DatasetTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.rows = []
        for split in SPLITS:
            images = self.root / "images" / split
            labels = self.root / "labels" / split
            images.mkdir(parents=True)
            labels.mkdir(parents=True)
            for n in (0, 1):
                key = split + str(n)
                self.rows.append([key, key, split, "yes", "normal", str(n)])
                Image.new("RGB", (32, 32), (len(self.rows) * 30, 50, 60)).save(images / (key + ".jpg"))
                (labels / (key + ".txt")).write_text("12 0.5 0.5 1 1" if n else "")

    def check(self):
        with (self.root / "manifest.csv").open("w", encoding="utf8", newline="") as f:
            csv.writer(f).writerows([FIELDS, *self.rows])
        return validate(self.root)

    def test_counts(self):
        self.assertEqual(sum(self.check().values()), 6)

    def test_requires_approval_and_independent_scenes(self):
        self.rows[0][3] = "no"
        with self.assertRaisesRegex(ValueError, "approval"):
            self.check()
        self.rows[0][3] = "yes"
        self.rows[-1][1] = self.rows[0][1]
        with self.assertRaisesRegex(ValueError, "scene"):
            self.check()

    def test_blocks_duplicates_and_unlisted_files(self):
        image = (self.root / "images/train/train0.jpg").read_bytes()
        (self.root / "images/test/unlisted.jpg").write_bytes(image)
        with self.assertRaisesRegex(ValueError, "Unexpected file"):
            self.check()
        (self.root / "images/val/val0.jpg").write_bytes(image)
        with self.assertRaisesRegex(ValueError, "Duplicate photo"):
            self.check()

    def test_checks_classes_geometry_and_counts(self):
        for invalid in ["13 0.5 0.5 1 1", "1 nan 0.5 1 1", "0 0.4 0.5 1 1", ""]:
            (self.root / "labels/test/test1.txt").write_text(invalid)
            with self.assertRaises(ValueError):
                self.check()
