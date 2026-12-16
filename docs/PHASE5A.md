# Phase 5A · Preserving offline work and safe retries

BlueWaste Android 1.4.0 (build 5) and the web forms use the existing API for keyed submissions and single-file upload retries. The database schema, Android package ID and signing configuration are unchanged.

## Flutter queue

A citizen submission copies and prepares its photos, then saves the owner, submission UUID and durable paths to Hive before its first request. The active sender excludes the entry from background sync. After a restart the saved entry is available for replay. Progress includes the remote report ID and confirmed photo count. A failed copy stops submission and leaves the form editable.

The reader accepts unversioned records and schema version 1. It preserves undecodable data, unknown formats, mismatched keys and ownerless records in place. These items are excluded from automatic sync, retry and discard. Never assign an owner based on the account currently using the device. If a recovery notice appears, keep the app installed and preserve its data until the owner and format can be established. No bulk repair or automatic deletion of unknown folders is performed.

A missing citizen photo pauses the report. Choose **Restore photo** in the pending reports banner and select the original image for the indicated position. Previously uploaded photos and the remote report ID are retained. If several photos are missing, repeat for each slot. The app cannot reconstruct a deleted original or prove that the user selected the exact original file. An offline draft cannot be recovered from a database backup alone.

## Web retries

The citizen forms share the existing server submission contract. The tab stores a random UUID under a SHA-256 fingerprint of the owner, report fields and ordered photo contents. Each upload uses the UUID and the original file position. Finishing all uploads clears the matching key. The submission key is scoped to the tab and the account. Raw fields and photo bytes are not written to browser storage by this mechanism.

After a reload, re-enter the same details and select the same files in the same order. Browser form contents are not restored automatically. Closing the tab, clearing its storage or changing a field can start a different submission. If uncertain, check My Reports before submitting again. The web flow requires a secure browser context and session storage.

## Verification before a public rollout

- Use an isolated test environment with the Phase 4 API or later. Verify a lost response after creating a report and after accepting an image. Confirm one report and one copy of each photo.
- Upgrade a physical Android test phone with existing citizen drafts and cleanup proof. Check low storage, app termination after the first server write, account switching, restoring a missing photo and restarting twice. Keep the existing signing identity.
- In a browser, retry a partially uploaded report, then intentionally submit a second identical report after the first completes. Verify distinct IDs for the two intentional submissions.
- Keep pending work on its original device and account. Earlier app builds can remove unreadable entries during sync. Avoid downgrading or clearing storage as a recovery step.
