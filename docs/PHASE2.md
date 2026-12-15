# Phase 2 workflow and release checks

The backend and Next.js dashboard import the same Prisma client. The schema and
migration history live in `backend/prisma`. Use the repository root for builds.
The mobile app continues to use the HTTP API.

## Release order

1. Back up the target database and check migration status. For a managed
   PostgreSQL instance, use a direct connection in the migration shell.
2. Apply the committed migrations with `npm exec --workspace=backend -- prisma migrate deploy`.
   Check `npm exec --workspace=backend -- prisma migrate status`. Investigate
   any unexpected history differences before continuing.
3. Generate the client with `npm run generate --workspace=backend` and restart
   the API and web app. Deploy the updated mobile client for the photo owner controls.
   On Windows, close processes using the old Prisma DLL before regeneration.
4. Check Report Management, Spam, the worker's tasks, and a completed report.
   Keep the migration in place if rolling application code back. Older API versions
   can create unowned photos and bypass the new workflow rules.

## Workflow rules

- An administrator verifies or rejects a pending submission. Verification also
  verifies pending, unscheduled, visible reports grouped in the same incident.
  Rejection and completion apply only to the selected report.
- Scheduling links verified reports to an operation. An administrator can
  repair an older scheduled report with no linked operation by returning it
  to Verified. A verified standalone assignment waits for a schedule.
- Assigned workers start a scheduled task or operation. Locations added to an
  ongoing operation enter In Progress. An assigned worker can finish a location
  when that report has at least one cleanup photo. Only its uploader can remove
  it, while still assigned and while the task is in progress.
- A schedule completes only after all active locations are cleaned. Cancellation
  or archival returns unfinished locations to the verified pool. Cleaned reports
  retain their original links, photos, CUD numbers and crew history.
- Restoring spam records the previous analysis in the activity log and clears
  the spam classification. Unscheduled submissions return to Pending. A stale
  analysis response cannot overwrite a manual restoration.

## Historical data

The migration recovers photo ownership only from an unambiguous recorded upload
event matching both image and report. Photos without reliable evidence remain
visible and locked. The crew snapshot for old completions uses available
assignments at migration time. It cannot recover deleted assignments or prove
attendance. Subsequent completions snapshot their crew at the status transition.

## Repeatable PostgreSQL check

Use an empty local PostgreSQL database named `bluewaste_test_<suffix>` with a
fresh name for each run. The check writes test records, replaces Cloudinary
with a local stub, and leaves the database available for inspection. Run these
commands from the repository root in a separate PowerShell session. Replace
the sample URL with a disposable connection on IPv4 loopback.

```powershell
$env:PHASE2_TEST_URL = 'postgresql://test_user@127.0.0.1:5432/bluewaste_test_workflow'
$env:DATABASE_URL = $env:PHASE2_TEST_URL
npm exec --workspace=backend -- prisma migrate deploy
npm exec --workspace=backend -- prisma migrate status
npm run test:postgres --workspace=backend
```

The test uses authenticated API requests from separate test accounts. It
checks concurrent starts and completions, ownership, reassignment, archival,
mixed completion and cancellation, restoration, and transaction rollback
after a simulated incident update failure.
