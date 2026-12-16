# Phase 4 performance and reliability

Changes are local. No new database migrations, production settings, signing credentials or public downloads are part of this change.

## What changed

| Area | Behavior and trade-offs |
| --- | --- |
| Report creation | Flutter generates one UUID per submission and reuses it for retries and the offline queue. The API derives the report ID from the authenticated owner and key, including anonymous submissions. The existing primary key serializes concurrent inserts. Replays return the same report without another history entry or notification. Changed title, description, location, anonymity or a soft-deleted record produces HTTP 409. |
| Offline synchronization | New submissions bypass the approximate location and time search. Existing queue entries without a key retain legacy recovery. A 429 stops the current pass without consuming a failed attempt. The existing per-photo IDs still protect upload retries. |
| Database and dashboard | Reverse geocoding happens before opening the transaction. Dashboard stats use one filtered aggregate for the previous five counts. Both charts share a date-bucket scan using Manila boundaries. The dashboard cards retain their all-time scope and can stream separately. |
| AI and photos | The mobile app validates the two bundled tensor layouts, shares model initialization, prepares oriented images off the UI thread and uses flat float buffers. Invalid scores and unsupported tensors fail analysis. Images over 32 MiB are rejected locally. Decoding is limited to one frame and 40 megapixels. JPEGs over 1 MiB are recompressed when smaller, with a 4 MiB upload ceiling. Originals can be streamed from disk. |
| Server analysis | Skip primary photos with completed grading. Limit remote image retrieval to 15 seconds and 10 MiB, including chunked responses. On Vercel, wait for ungraded primary photo analysis with a 25-second network budget shared by download and inference. This can add latency to that upload. Provider failure preserves the saved photo and leaves the report available for review. |
| GPS and maps | Automatic report fixes require accuracy within 50 meters and age within 30 seconds, allowing five seconds of positive clock skew. Manual map selection remains available. Latitude bands restrict candidate searches while preserving seed order and exact Haversine checks. Non-admin radius queries skip images, schedules and distance matrices. Dense admin groups still compute all pairs. Heatmap invalidation changes the Redis generation and lets old data expire within 60 seconds. |
| Notifications | Polls read a committed per-user revision and only return creations up to that revision. The next poll covers racing inserts. The web tab stores the last delivered revision and session ID to resume after refresh. It stores no notification content in that checkpoint. |
| Rate limits | Next upload and AI routes share a 20 per minute allowance per authenticated user. Express retains separate IP-based quotas. Both use local limits on Redis errors or timeouts. Local counters are independent across instances. |
| Monitoring | Watch for report_replayed, report_analysis_received, report_analysis_failed, analysis_processing_failed, analysis_notification_failed, report_notification_failed, rate_limit_fallback and geo_cache_invalidation_failed. AI events include duration and provider. On the Next server, watch for the shared upload limiter warning. |

## Local evidence

The isolated PostgreSQL database applied all 24 migrations. The workflow tests include concurrent retries, two owners using one key, separate keys for the same location, conflict handling and soft deletion. The new submission test is part of the existing backend test:postgres command. Run it only on a fresh migrated loopback database with PHASE2_TEST_URL pointing to that disposable database.

The comparison used 5,000 synthetic reports plus workflow fixtures. The previous and updated stats, daily and monthly trends and severity distributions matched, including timestamps on either side of Manila midnight. On one local run, grouping 2,600 synthetic points took 463 ms before and 35 ms after in the backend, and 410 ms before and 34 ms after in the web helper. The complete returned groups matched. These timings depend on geographic distribution and machine load.

The local ARM64 QA build is 82,430,480 bytes versus 135,462,524 bytes for the previous universal APK. Both bundled models are present. The size difference largely reflects the narrower device target. The QA build uses a loopback API, the existing development signing configuration and version 1.2.0+3. Keep it out of public downloads.

## Rollout checklist

1. Run the backend and web tests, TypeScript checks, production builds, Flutter analysis and Flutter tests. Keep test credentials isolated from live services.
2. Deploy the backend and web first. Verify the same authenticated POST to /api/reports with the same clientSubmissionId returns the same ID twice. Use a test environment for write checks. Older servers ignore the new key and may duplicate retries. Keep support for the key during any rollback after mobile distribution.
3. To enable distributed limits, configure UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN as server-only settings for both runtimes. Use a separate Redis database per environment. Verify quotas across two instances, Retry-After on 429, local fallback during outages and cache refresh after edits. Without these settings only process-local quotas apply.
4. Exercise report creation with a dropped response, offline photo resume, notification refresh, GPS rejection and manual map selection on a physical device. Check known waste and clean photos against the bundled model, including rotated images. Compare latency and memory on a low-memory device. Test the server provider separately. The local suite uses mocks for remote providers and Redis.
5. Before distribution, select the next release version and verify the API URL and signing plan. Run scripts/build-android-arm64.ps1 for the smaller ARM64 build. The script also writes Flutter's standard app-release.apk, so keep versioned copies outside the build folder. Build a separate universal APK for other devices with flutter build apk --release. Confirm an in-place update using a test device before publishing.
