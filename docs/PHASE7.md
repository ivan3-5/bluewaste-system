# Phase 7 · System reliability and quality assurance

Verification on December 17, 2026, based on `6efb631` plus the Phase 7 changes. This document covers local QA and pre-release checks. No schema change, training job or user-data migration is needed. [Phase 6E](PHASE6E.md) remains a separate model handoff.

## Results and open checks

| Area | Evidence | Limit |
| --- | --- | --- |
| 7A · Regression | 194 backend, 193 web and 94 Flutter tests passed. Both TypeScript checks, Flutter analysis and the isolated Next.js production build passed. | The opt-in Phase 6C tensor export was skipped. |
| 7B · API and database | Chrome recorded zero inbox list reads with the bell closed during dashboard reload. Four pagination cases cover short, full, empty first and out-of-range pages. | Request and query counts were tested. Production latency and peak load are unmeasured. |
| 7C · Error handling and monitoring | Tests covered request correlation, a malformed body, throttling, server failure, private values and long polls. | Logging is implemented locally. No production alerts or thresholds were configured remotely. |
| 7D · Web and mobile feedback | Chrome simulated an unavailable inbox and verified retry. Flutter simulated a queue read error and recovery with both pending and held items. | Chrome exercised the administrator flow. Citizen and worker web pages share the error component and passed build checks. |
| 7E · End to end | Two fresh loopback PostgreSQL 17 databases each applied 24 migrations. All eight concurrency and retention checks passed. Chrome, Flutter and Express passed the workflow below. Both test servers were stopped. Android emulator upgrade and restart checks passed. | Live uploads and physical-device recovery remain unverified for this change. |

## Findings and changes

**Queue safety.** A throttled report previously kept its own retry deadline, but a reconnect could send the next queued report immediately. [OfflineService](../mobile_flutter/lib/src/features/reports/data/offline_service.dart) now checks the active owner's queued 429 deadline before starting background uploads. It stores an optional `rateLimited` flag alongside `retryAt`. Existing unversioned and version 1 records stay readable. Older deadlines without the flag retain their previous per-item behavior. Server errors continue to back off per item.

The restart test stages two reports for one account, waits 119 of 120 simulated seconds, and checks the complete saved queue for changes. A different account can upload meanwhile. Both original reports resume when the deadline expires. The compatibility test reopens an unversioned citizen item and a version 1 worker draft and checks the submission ID, untouched draft and photo bytes.

A queue summary read error previously hid the banner. The [banner](../mobile_flutter/lib/src/features/reports/presentation/widgets/pending_reports_banner.dart) now offers a read retry without discard actions. Items needing recovery remain visible alongside pending items. An unexpected sync exception no longer puts raw exception text into the saved error message.

**Notification traffic.** The bell previously requested the first page every 20 seconds while closed. [Web queries](../web/src/hooks/useNotifications.ts) now scope results to the current user and enable the bell list only while open. Unread counts, live synchronization and open inbox pages continue independently. All three web roles get retry feedback for list failures. A failed mark-all operation now raises an error toast.

The [notification service](../backend/src/services/notification.service.ts) infers the total from a short last page or an empty first page, avoiding one count query. Full pages and empty later pages still require a count after fetching the rows. Monitor those pages for additional round-trip latency.

**Monitoring.** The [request monitor](../backend/src/middleware/requestMonitor.ts) runs before rate limiting and body parsing. Correlate the response's `X-Request-ID` with `req.requestId` in the request log. Review `event`, route template, method, `statusCode` and `durationMs`. Request diagnostics omit raw paths, query strings, headers, bodies and exception details. Review other application logs separately.

| Event | Investigation |
| --- | --- |
| `request_failed` | Group 5xx responses by route and release. Check dependent services before retrying writes. |
| `request_throttled` | Inspect 429 frequency alongside queue retries and shared quota availability. Respect `Retry-After`. |
| `request_slow` | Investigate requests taking at least two seconds. This is an initial diagnostic threshold. Notification sync and streaming are excluded from slow classification. |
| `request_interrupted` | Compare disconnects with network changes, timeouts and aborted page requests. Verify persisted IDs before resubmitting. |

## Repeat the checks

Run tests with synthetic configuration, local dependency stubs and no live credentials. From the root in PowerShell, run each command separately and check its exit status.

```powershell
npm.cmd run test --workspace=backend
& ./node_modules/.bin/vitest.cmd run --config web/vitest.config.ts
& ./node_modules/.bin/tsc.cmd --project backend/tsconfig.json --noEmit --incremental false
& ./node_modules/.bin/tsc.cmd --project web/tsconfig.json --noEmit --incremental false
Push-Location mobile_flutter
try {
  flutter test --no-pub --concurrency=1 --reporter expanded
  flutter analyze --no-pub
} finally { Pop-Location }
```

1. Follow [Phase 6B](PHASE6B.md#running-with-chrome) using `out/phase7` for the staging folder and tools. Include the current web and shared utility changes in the staged source. The archive command in that guide uses committed files only. Exclude all environment files and build with the dummy loopback database URL.
2. Set `PHASE7_QA=1`, `PHASE6D_REVIEW=1` and `PHASE6_BROWSER=1` in the workflow shell. Set `NODE_PATH` to the absolute `out/phase7/tools/node_modules` directory. Run the [Phase 6A workflow](PHASE6A.md#repeating-the-test) on a new empty loopback database. Run `npm.cmd run test:postgres` in `backend` with `PHASE2_TEST_URL` set to a second fresh migrated loopback database. Never reuse a live or development database.
3. Check the [Chrome assertions](../backend/tests/phase6-browser.cjs) for closed-bell traffic, failed-load recovery, sign-in, read status, photo review and the November 19, 2026 date across details and both modals. Confirm 102 unique stream events from 102 expected IDs.
4. Lost successful replies and duplicate key attempts are intentional. Verify the final assertions after Flutter process restarts. This run retained one citizen report with two photos, one proof credited to the correct worker, one completion and the original report date. Cloudinary and AI calls were stubbed.

## Android upgrade and release checks

On December 17, 2026, a dedicated Android 16 emulator accepted the universal release APK 1.7.0+8 over 1.6.0+7 in place. Two offline cold starts retained the synthetic file, app ID, credential-encrypted and device-encrypted storage directory inodes, and first install time. The APK includes ARMv7, ARM64 and x86_64 libraries and keeps the minimum SDK at 24. Its SHA-256 is `a75dd00c2751b0cbc1461e8ad3cacca891ab07c349263bd93b969c68f85ff84e`. Both APKs use the existing Android debug certificate. Keep that key private and plan signing continuity before changing certificates.

The emulator check used a storage marker. The separate Flutter workflow exercised real queue serialization and synthetic photo bytes. Physical phone testing with a queued submission remains open. The encrypted pre-release database backup was restored into an isolated PostgreSQL 18 instance. All 19 table fingerprints, column definitions and schema objects matched. The backup includes media references and excludes cloud media bytes and unsynced device data.

### Physical device procedure

Use a dedicated device with synthetic accounts and a test API. Record the installed app ID, signing certificate, build number and Android version. Queue a two-photo citizen report and a worker proof under their respective owners. Record submission and upload IDs, timestamps and file digests in the test fixture. Force-stop while offline and install a higher build in place with the same app ID and certificate. Do not uninstall, clear storage or downgrade.

Reopen offline and compare owners, IDs, progress and every photo digest. Reconnect with the original owner. Interrupt a successful reply, reopen and verify exactly one report, two citizen photos, one proof, one completion and no duplicate alerts. Hold release for any missing bytes, ownership mismatch or duplicate write. Preserve the device and queue for diagnosis. Confirm a restorable backup and the previous release artifacts before a separate production rollout.
