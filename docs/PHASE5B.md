# Phase 5B · Recovering interrupted reports

This change uses the existing API, tables, Android package and Hive box. No production migration, queue reset or new APK version is required to test the source locally. A public mobile rollout still requires a signed, higher-version build.

## How retries work

- Flutter keeps the original submission ID, report ID, ordered paths and upload progress. A server response must identify the expected photo, report and type. Cleanup proof must also identify the signed-in worker. Only a confirmed `CLEANED` response for that task finishes a queued completion.
- The API derives an image ID from SHA-256 over the JSON array of report ID, photo type, owner ID and exact upload key. The clients compare the first 16 bytes formatted as a UUID. Keep this contract and the mobile single-file suffix stable across releases. The ID confirms the upload slot. It does not prove the contents of a user-selected replacement.
- The API accepts older unkeyed requests. A supplied key requires one file and 1–96 letters, digits, underscores or hyphens. Invalid keyed requests return HTTP 400 before cloud storage. Replays of removed proof return an empty list. The app retains the local copy for review.
- Connectivity changes, app resume, sign-in and the existing 30-second timer trigger mobile sync. HTTP 408 and server errors back off from 30 seconds to 16 minutes. Rate limits wait at least 30 seconds. A longer server retry deadline takes precedence and survives a restart in the optional UTC `retryAt` field. Network loss leaves the submission eligible for reconnect. The app must be running to sync.
- Web forms retry transient keyed writes up to twice. Delays start at one and two seconds. A server wait longer than ten seconds leaves the next attempt to the user. The browser keeps the citizen submission key in the current tab. After a reload, re-enter the same fields and select the same files in order. Web cleanup retry keys last for the lifetime of the selected file object.

## Preserving existing work

Keep the original app installed, its storage intact and the same user signed in. Use **Restore photo** to select the original missing citizen photo or submitted cleanup proof. Confirmed earlier slots and the task ID stay attached. Editable cleanup drafts stay local until submitted. **Discard** removes only unchanged failures of the selected type that were present when the confirmation opened.

Unversioned and version 1 rows remain readable. Ownerless, unreadable, inconsistent or unsupported records stay in storage. If an older creation may have reached the server without a submission key, compare it with the original account's reports before any manual recovery. An unmatched legacy photo also needs review. Avoid resubmitting, clearing storage or downgrading an app with unresolved work. A database backup cannot restore unsynced files on a device.

## Verification and rollout

The regression suite covers interrupted writes, lost responses, unrelated photo IDs, account changes, old queue records, retry deadlines, missing proof, stale discard confirmations and simultaneous submissions. The PostgreSQL integration test in `backend/tests/phase2-postgres.cjs` requires a newly migrated, empty loopback test database. It uses synthetic accounts and mocked cloud storage and analysis.

Before releasing, verify a signed in-place upgrade on a test device with pending citizen reports and worker proof. Interrupt the connection mid-upload, restart twice and check that each intended report and photo appears once. Review any held records on the original device. No real account or production database is needed for this test.
