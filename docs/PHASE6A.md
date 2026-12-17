# Phase 6A · Local workflow verification

## What the test covers

The workflow starts one Express server on loopback. Flutter's report, queue and notification services and the dashboard's authenticated Axios client talk to the same API and PostgreSQL database. The test supplies synthetic users, a reporting zone and a pre-graded submission. It substitutes local storage for the phone's application directory and stubs Cloudinary. No schema change or APK upgrade is required.

1. A citizen submits an anonymous report with two photo slots. The test discards successful responses for creation and the first photo. It closes and reopens Hive between attempts, verifies the owner and queued ID, then checks for one report, two images and one submission alert. The live Flutter alert and inbox must agree.
2. A dashboard administrator signs in, checks the anonymous report and inbox, verifies the report and schedules two workers. Both workers must see it. An unrelated worker and a different citizen must be denied access.
3. Both workers start concurrently. Completion without proof must fail. The second worker submits proof through Flutter. The test loses the photo and completion responses, reopens the queue and retries. It verifies proof ownership, one history entry for each transition, a completed schedule and the original creation timestamp in the citizen's record.
4. A separate recipient receives one locally published notification and 101 direct database inserts. The stream must deliver all 102 IDs once, in database revision order. This simulates an independent writer without a second server.

## Repeating the test

Install workspace dependencies, generate the backend Prisma client and resolve Flutter packages first. Use a fresh, disposable PostgreSQL database on 127.0.0.1 for every run. In a dedicated PowerShell session from the repository root, replace the example connection string with that database's local test credentials and port.

```powershell
$env:PHASE6_TEST_URL = 'postgresql://qa:local-only@127.0.0.1:5432/bluewaste_test_phase6a'
$env:DATABASE_URL = $env:PHASE6_TEST_URL
Set-Location backend
& ../node_modules/.bin/prisma.cmd migrate deploy --schema=prisma/schema.prisma
if ($LASTEXITCODE) { throw 'Local migration failed' }
npm run test:workflow
```

The workflow refuses non-loopback URLs, unexpected database names and existing users or reports. It does not truncate or reset tables. Dispose of the test database separately. The launcher removes the temporary queue after both Flutter processes finish. Run the existing `npm run test:postgres` concurrency suite against a separate empty, migrated database using `PHASE2_TEST_URL`.

The [Phase 6B checks](PHASE6B.md) extend this workflow with Flutter process restarts and an optional Chrome session.

The workflow deliberately causes timeouts and a duplicate insertion attempt. Check the final assertions and exit code. Routine Vitest and Flutter runs exercise the classification cases alone unless the workflow launcher supplies the stage and loopback URL.

## Findings and limits

- Before the fix, the SSE endpoint delivered 101 frames for 102 inserts. Only 100 IDs were distinct. Local publish and polling both emitted the first event, and polling kept reading page one. Local publish now wakes the same revision reader used by polling. The retest delivered 102 distinct IDs in order. The current web and Flutter clients use the separate `/notifications/sync` endpoint.
- A read request for a missing or someone else's notification previously returned success even when zero rows changed. Both read and unread now return 404 in this case. The owner's unread count stays unchanged.
- The mobile and sample Python classifier checks covered counts 0, 3, 4, 13, 14, 25 and 26. Web checks covered the corresponding provider responses. On the desktop LiteRT CPU runtime, both bundled models returned finite confidence values and zero candidates at or above 0.30 for solid black, gray and white inputs. Measuring real accuracy requires labeled, held-out waste and clean images.
- This run exercises client services and HTTP routes. It does not validate browser rendering, physical Android upgrades, operating-system process termination, real cloud uploads or a live inference provider. Use a test device with synthetic pending work for an in-place upgrade and offline restart check before a mobile release.
