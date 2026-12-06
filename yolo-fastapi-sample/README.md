---
title: BlueWaste YOLO Analyzer
emoji: ♻️
colorFrom: blue
colorTo: green
sdk: gradio
sdk_version: "5.38.0"
app_file: app.py
pinned: false
tags:
  - yolo
  - yolov8
  - waste-detection
  - gradio
  - zerogpu
  - object-detection
  - garbage-classification
license: mit
short_description: YOLOv8 waste detection API for BlueWaste system
---

# BlueWaste YOLO Analyzer

A Gradio service that analyzes waste images using a two-layer YOLO pipeline.
Hugging Face Spaces can run it with ZeroGPU. For local setup, install
`requirements.txt` and run `python app.py` from this directory.

## Endpoints

| Endpoint | Method | Description |
|---|---|---|
| `/gradio_api/call/analyze` | POST | Submit two-layer waste analysis with severity scoring |
| `/gradio_api/call/predict` | POST | Submit COCO object detection |
| `/gradio_api/call/detect` | POST | Submit simplified custom-model detection |
| `/gradio_api/call/{operation}/{event_id}` | GET | Stream the result for a submitted job |

## Analysis pipeline

**Layer 1** — `yolov8n.pt` (COCO): Spam filter — checks if any visible object exists in the image.

**Layer 2** — `weights/best.pt` (custom-trained): Classifies waste with 6 classes:
`plastic`, `glass`, `metal`, `paper`, `organic`, `other`

**Severity scoring** based on the total number of waste items detected (`waste_count`):

| Waste items detected | Severity |
|---|---|
| 26+ | High |
| 14–25 | Medium (`MODERATE`) |
| 4–13 | Low |
| 0–3 | None (`SPAM`, `has_waste: false`) |

The payload returns one of `SPAM`, `LOW`, `MODERATE`, or `HIGH` as
`severity`. This grade determines `has_waste`. The raw count can include
detections from a photo graded `SPAM`.

## Usage

Set `YOLO_API_URL` to the HTTPS Space URL or the full named endpoint on a
self-hosted Gradio analyzer, such as `http://127.0.0.1:8000/gradio_api/call/analyze`
for local development. The BlueWaste client submits the image as Gradio
`FileData`, receives an `event_id`, and reads the result from the matching
event stream. Use Gradio's browser UI to submit an image interactively.
