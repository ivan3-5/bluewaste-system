"""Run with python -m unittest discover -s scripts -p test_evaluate_waste.py."""
import csv
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

import numpy as np
import yaml

from evaluate_waste import MODELS, decode, grade, match, summarize, write_comparison


class BenchmarkTests(unittest.TestCase):
    def test_class_order_matches_bundled_detector(self):
        with zipfile.ZipFile(MODELS / "best.tflite") as model:
            names = json.loads(model.read("metadata.json"))["names"]
        config = MODELS.parents[2] / "yolo-fastapi-sample/config/waste-dataset.yaml"
        self.assertEqual(yaml.safe_load(config.read_text())["names"], {int(i): n for i, n in names.items()})

    def test_severity_boundaries(self):
        self.assertEqual([grade(n) for n in (0, 3, 4, 13, 14, 25, 26)],
                         ["SPAM", "SPAM", "LOW", "LOW", "MODERATE", "MODERATE", "HIGH"])

    def test_confidence_and_suppression(self):
        output = np.zeros((1, 17, 8400), dtype=np.float32)
        output[0, :4, :3] = .5
        output[0, 4, :2] = [.3, .29]
        output[0, 6, 2] = .6
        self.assertEqual([label for label, _ in decode(output, False)], [2])
        self.assertEqual(len(decode(output, True)), 2)
        output[0, 4, 0] = np.nan
        with self.assertRaises(ValueError):
            decode(output, False)

    def test_duplicate_box_cannot_claim_same_target_twice(self):
        box = (0, 0, .5, .5)
        result = match([(9, box), (9, box)], [("Clear plastic bottle", box)], {"9": "pet_bottle"})
        self.assertEqual(result["matched"], 1)
        self.assertEqual(result["correct_class"], 1)
        self.assertEqual(result["extra"], 1)
        self.assertEqual(result["missed"], 0)

    def test_report_decisions_and_grade_are_separate(self):
        stats = summarize([{"actual": a, "predicted": p} for a, p in [(0, 0), (3, 4), (4, 3), (15, 10)]])
        self.assertEqual([stats[k] for k in ("TP", "TN", "FP", "FN")], [1, 1, 1, 1])
        self.assertEqual(stats["exact_severity"], 1)
        self.assertEqual(stats["mae"], 1.75)

    def test_export_keeps_raw_counts_and_gate_effect(self):
        mobile = {"results": {mode: [{"id": 4, "predicted": 2, "objects": {"matched": 1}}]
                              for mode in ("stretch", "dark", "blur", "letterbox")}}
        server = {"results": [{"id": 4, "actual": 6, "predicted": 0, "passed": False,
                               "ungated": 5, "objects": {}}]}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "comparison.csv"
            write_comparison(path, mobile, server)
            with path.open(encoding="utf8", newline="") as f:
                row, = csv.DictReader(f)
            self.assertEqual((row["reference_grade"], row["offline"], row["offline_grade"]),
                             ("LOW", "2", "SPAM"))
            self.assertEqual((row["server"], row["ungated"], row["server_matched"]), ("0", "5", "0"))
            with self.assertRaises(FileExistsError):
                write_comparison(path, mobile, server)
