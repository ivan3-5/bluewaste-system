# Phase 3 security and access control

## Release status

Local implementation and verification only. The production database password previously embedded in `backend/scripts/add-gemini-columns.js` must be treated as compromised. Removing the literal from the working tree leaves old revisions, deployed copies, clones and cached artifacts unchanged. Arrange rotation promptly with the authorized Neon and Vercel project owners. Keep credentials, connection URLs, tokens and raw request logs out of tickets, chat and Git.

Phase 3 uses the existing `WebSession` table for both clients. There is no new migration. The expected Phase 2 baseline contains 24 migrations ending with `20261215010000_stabilize_cleanup_workflow`. Plan for users to sign in again. Have field workers sync queued reports and photos from their original accounts before the release.

## Configuration checklist

| Setting | Required behavior |
| --- | --- |
| `DATABASE_URL` | Express and Next must connect to the same database and schema within each environment. Use the provider's pooled URL for runtime and retain the supplied TLS settings. |
| `DATABASE_URL_UNPOOLED` or other direct URL | Update every direct consumer. Prisma in this repository reads `DATABASE_URL`. Use a direct URL in a separate maintenance shell when checking migrations. |
| `JWT_SECRET` and `REFRESH_TOKEN_SECRET` | Two independent high-entropy secrets shared by the backend and Next server within an environment. Never expose either via `NEXT_PUBLIC_`, Flutter or the landing page. Use different keys in development, preview and production. |
| `WEB_URL` | Exact portal origin for Express CORS and backend requests to the Next analysis route. Verify that the destination is the same trusted deployment. |
| `NEXT_PUBLIC_API_URL` | Prefer `/api` on the portal in production. The dashboard server must receive the host-only `web_refresh_token` cookie. For local development use the same hostname for both ports, such as localhost on 3000 and 5000. |
| `ALLOWED_ORIGINS`, `MOBILE_URL` | Set only exact trusted browser origins. Check any configured Vercel deployment origins. Native Flutter requests can omit Origin. |
| `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` | Configure together for shared Express throttling. Without Redis, Express limits apply per instance. Next upload limits are per user per instance even with Redis. Plan a shared gateway limit if a deployment-wide cap is needed. |
| Image and analysis settings | Preserve server-only Cloudinary and analysis provider settings. Check the selected provider, timeout and native Sharp support in the release environment. |

## Rotate the exposed database credential

1. The owner should inventory all consumers of the affected Neon role, including pooled and direct URLs, Vercel environments, CI jobs, maintenance scripts and ignored local environment files. Check access logs from the earliest known exposure, investigate unexpected activity and preserve audit evidence securely.
2. Record the database, branch, role, deployment identifiers and row counts for users, reports, photos, schedules, assignments and completed cleanups. Take a new encrypted backup or protected snapshot. Verify recovery into an isolated database and check sample completed records, relationships and photo references. Database backups hold photo references. Verify media retention separately.
3. Prefer a replacement application login with the minimum required schema, table, sequence and function privileges. Keep schema ownership and migration permissions separate where feasible. Test the new login on a private copy first. If the current role must be reset in place, coordinate a maintenance window, pause writes and drain jobs before resetting its password. Do not drop the role or its owned objects.
4. Generate credentials through the approved provider or secret manager. Update all affected pooled and direct connections securely. Preserve the correct host, database, schema and TLS parameters. Rotate signing keys together on both servers for a clean session cutover. Reconfigure local ignored files using development credentials only.
5. With replacement credentials staged, redeploy or restart every affected consumer. Keep the interval in which both database logins are valid as short as possible. Disable the exposed login or reset its password, then terminate remaining sessions using the old credentials, including pooled connections, in coordination with the owner. Confirm new connections succeed and the retired credential is rejected. Verify that unrelated roles and database objects remain intact.
6. Review Git history, build logs, CI caches and old deployments for copies. Restrict access to exposed artifacts. Coordinate any history rewrite separately with repository owners and contributors. Record the rotation time and verification results without secret values.

## Local verification

Use a fresh test checkout with no production environment files. Set test-only keys, dummy Cloudinary values, a loopback `WEB_URL`, and a disposable PostgreSQL `DATABASE_URL`. Leave live Redis, email and AI credentials unset. Use an empty database on 127.0.0.1 named `bluewaste_test_<suffix>` with a direct URL and no query parameters. Set `PHASE2_TEST_URL` to the same URL. The PostgreSQL suite creates its own fixtures and requires a fresh database for each run.

From the repository root, install the locked dependencies and run the following in PowerShell. Stop if the target check fails or any command fails.

```powershell
$target = [uri]$env:DATABASE_URL
if ($target.Scheme -ne 'postgresql' -or $target.Host -ne '127.0.0.1' -or
    $target.AbsolutePath -cnotmatch '^/bluewaste_test_[a-z0-9_]+$' -or $target.Query -or
    $env:PHASE2_TEST_URL -cne $env:DATABASE_URL) { throw 'Disposable local database required' }
npm ci
npm exec --workspace=backend -- prisma migrate deploy
npm exec --workspace=backend -- prisma migrate status
npm run test:postgres --workspace=backend
npm exec --workspace=backend -- vitest run
npm exec --workspace=web -- vitest run
npm run backend:build
npm run web:build
Set-Location mobile_flutter
flutter pub get
dart analyze lib/src/core/providers.dart lib/src/features/auth/data/auth_service.dart lib/src/features/auth/presentation/auth_controller.dart test/session_security_test.dart
flutter test --no-pub
```

Never run the fixture suite, database reset, schema push or legacy column script against a live database. No data conversion or session-table truncation is required.

## Rollout and acceptance

1. Review the Phase 3 diff separately from unrelated working tree changes. Build the backend and web app together and verify them in a protected preview using a separate database, separate keys and synthetic accounts. For Vercel, verify root routing in `vercel.json`. All four dashboard APIs should reach their guarded Next handlers before the generic Express route. Check browser cookies and server-rendered report pages through the actual host.
2. Prepare an Android release with a higher version code and the correct signing identity for installed devices. Test an upgrade with pending offline work. Verify the configured API and optional analysis origins. Existing APKs do not gain the new logout and request-replay behavior from a server deployment.
3. Coordinate the credential change and app release with the owners. Promote the matching portal and API together. Restrict access to obsolete deployments, invalidate stale dashboard caches, release the verified mobile build, then resume normal traffic after the checks below pass.

| Test | Expected result |
| --- | --- |
| Guest opens dashboard list and known report URL | Login redirect with no private report content in HTML or the server component payload. Protected JSON routes deny access. |
| Citizen and field worker visit admin URLs | Redirect to their own area and HTTP 403 from admin APIs. Accounts requiring a new password must complete that flow first. |
| Administrator opens a synthetic anonymous report | List, details and charts load. Reporter identity, contact details and identifying history entries are hidden. |
| Browser authentication | Refresh credential is an HttpOnly cookie with Secure in production. No refresh grant in JSON or local storage. Verify activity, 15-minute idle expiry and logout across tabs. |
| Mobile authentication | Verify login, refresh, online logout and rejection of the old access and refresh tokens. Offline logout clears the device. The server grant may remain valid until its seven-day expiry or revocation. |
| Role and account changes | Deactivation, role change and password reset invalidate prior sessions. Password change preserves the current session and revokes other sessions. |
| Photos and privacy | A signed-in citizen can submit anonymously and attach photos to their own pending report. Only assigned workers can add proof during cleanup. Reject invalid, oversized and mismatched photos. Inspect the stored image for removed location metadata. Public maps show approximate coordinates without photos or addresses. |
| Workflow regression | Verify multi-worker assignment, spam restoration, transactional incident propagation, proof ownership and preserved completed records. Compare baseline counts and inspect the same archived records. |
| Load and errors | Verify retry behavior for throttled requests in preview. Monitor login failures, unexpected 403s, refresh loops, connection errors, upload failures, retries and server errors. Keep logs free of credentials. |

## Rollback

Pause promotion or restrict affected routes on unexpected data exposure, record discrepancies or sustained login and upload failures. Keep the replacement database credentials active. Redeploy a reviewed compatible release with the new secrets, or keep the portal in maintenance while applying a forward fix. A previous deployment can contain the exposed credential and lack dashboard authorization. Avoid blindly restoring it. Revalidate login, worker sync, report counts and completed records before reopening. A database restore is a separate owner-approved recovery decision if verified data damage occurred.
