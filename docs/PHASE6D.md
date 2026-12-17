# Phase 6D · Preventing false spam decisions

## Local implementation and data safety

Photo analysis can recommend review. The existing admin status workflow decides whether a submission is verified or rejected. The [Phase 6C evaluation](PHASE6C.md) motivated this safeguard. No model weights, detection thresholds, production records, Flutter storage keys, authentication data, or offline queue formats changed. There is no schema migration or backfill.

| Input or decision | Stored outcome |
| --- | --- |
| Negative YOLO grade, negative Gemini result, or legacy negative submission | Pending with the original negative photo category, null report severity, no spam flag and no retention date |
| Mixed photos with a positive strongest result | Retain the positive photo grade and every submitted photo. An older client flag alone cannot override this evidence. |
| Admin verifies a pending negative | Set the report category to with_waste and associate it with an incident transactionally. Keep the original photo analysis and status history. |
| Admin rejects a pending negative | Keep the report, photos and history in Rejected. |
| Earlier spam flags | Keep available under Spam for explicit restoration or removal. No age-based deletion. Previously deleted records are unchanged. |

The raw YOLO grade can still be `SPAM` in a detector response or legacy queue. The API treats this as a below-threshold observation. Both fresh and cached primary analysis responses return `PENDING` with `needsReview` for negatives. The legacy image endpoint retains its `CLEAN` photo status. The mobile and web clients no longer instruct users to remove inconclusive photos. Deploy the server changes before shipping updated clients because older servers still apply the earlier policy.

An administrator can open **Report Management → Needs photo review** at `/dashboard/reports?review=photos`. The database selects up to 500 of the oldest pending negative reports before pagination. Review the original photos and comment before choosing Verified or Rejected. Leave submissions pending if uploads appear incomplete. A pending negative cannot inherit verification from another report in its incident. A review stays off the waste map and out of severity totals until confirmed and graded.

## Photo quality and calibration

The Flutter detector and Next.js analysis endpoints use a common advisory rule on the 640 × 640 RGB input. Sample every fourth pixel, compare luminance with four neighbors two pixels away, and flag mean light below 42/255 or mean squared response below 36. These heuristics can flag low-texture scenes. They are uncalibrated for local phones. The user can still submit. The existing flat-frame check continues to ask for a retake when every channel varies by at most two levels. The model outputs can still differ between the mobile and server inference paths.

A local dataset can be prepared in the ignored `yolo-fastapi-sample/datasets/waste-v1` directory. Keep the actual authorization records outside the repository. Use only approved, de-identified images with faces, plates and sensitive metadata removed. No citizen media has been collected for this dataset.

1. Use a `manifest.csv` with header `image_id,scene_id,split,approved,condition,item_count`. IDs use lowercase letters, digits, underscores or hyphens. Use one scene ID for different angles or versions of the same scene. Keep each scene entirely in train, val or test.
2. For each entry include `images/<split>/<image_id>.jpg` and `labels/<split>/<image_id>.txt`. Mark `approved` as `yes` only after checking permission. Record normal, dark, blur or dark_blur as the condition.
3. Label each visible target using the [13 class IDs](../yolo-fastapi-sample/config/waste-dataset.yaml) and normalized YOLO center coordinates, width and height. Have a second reviewer confirm counts and clean scenes. A clean scene has an empty label file and count zero. Include genuine clean scenes and litter in every split, with representative cases near the severity boundaries.
4. Run `python -B scripts/check_waste_dataset.py yolo-fastapi-sample/datasets/waste-v1` with Pillow installed. The checker only reads files. It checks the declaration, split isolation, decoded image duplicates, boxes and counts. It cannot verify actual consent, detect all near duplicates or certify annotation quality. An empty dataset fails preflight by design.
5. Tune only on training and validation data. Reserve test scenes for the final blinded comparison on real devices and the serving model. Measure clean-scene false positives and recall per severity, lighting and class before adjusting thresholds.

## Verification on December 17, 2026

- Backend Vitest and TypeScript, web Vitest and TypeScript, isolated Next.js production build, Flutter tests and analysis, and four synthetic dataset checks.
- Run `python -B -m unittest discover -s scripts -p test_check_waste_dataset.py` for the preflight tests.
- In separate empty local PostgreSQL databases, run the existing [Phase 6A workflow](PHASE6A.md) and `npm run test:postgres` from backend. Set `PHASE6D_REVIEW=1` for the workflow. For Chrome use the [Phase 6B procedure](PHASE6B.md) with the current sources staged under `out/phase6d/source` and `PHASE6_BROWSER=1`.
- The workflow simulates lost successful replies to a legacy flagged submission, photo upload, worker proof and completion. Separate Flutter processes verify persisted queue fields and photo bytes before retry. The result was one report with two citizen photos, a successful admin review, a two-worker schedule, one proof and one completion. Chrome verified the review notification, queue, details and report dates. The notification stream returned 102 unique expected events.
- The database suite also covered old spam retention, an unassigned worker, repeated upload IDs, rejection with both images retained, and a retry after verification. The test databases were stopped and disposed of. Cloudinary was stubbed. No live database, deployed service or physical Android device was used.
