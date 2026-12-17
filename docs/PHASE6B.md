# Phase 6B · Browser and offline recovery checks

The [Phase 6A workflow](PHASE6A.md) now runs two independent Flutter test processes for each role. The first process saves pending work in a new temporary Hive directory. The second uses an existing test token for the same account, compares the queued record and every copied photo with the originals, and resumes sync.

- For the citizen, the server accepted the report and the first photo but both responses were lost. Recovery must leave one report with two photos.
- For the worker, the server accepted the cleanup proof and the completion request but both responses were lost. Recovery must leave one proof attributed to that worker and one completion history entry.
- The optional Chrome test opens the dashboard before the citizen submits. The signed-out browser must go to login, then the signed-in administrator must receive the report without a page refresh. The test marks the alert read and unread, reloads the inbox, opens the report and decodes its local test image.
- A separate date fixture uses a selected report made at 16:15 UTC on November 18, 2026, or 00:15 in Panabo on November 19. Chrome uses Los Angeles time. The details page and single-report modal must show November 19. The combined report date field must contain `2026-11-19` even though another report in the same schedule was submitted earlier.

## Local results on December 17, 2026

The Chrome workflow passed against the web build from `d40f30b` with synthetic records in PostgreSQL. All three date displays agreed. The inbox and image checks passed. The independent Flutter processes recovered both queued operations with identical photo bytes. The stream returned all 102 expected IDs once in database order.

The separate suites passed 176 backend tests, 185 web tests and 89 Flutter tests. Both TypeScript checks, the Next.js build and Flutter analysis passed.

## Running with Chrome

Use PowerShell 7 from the repository root with Chrome, Flutter and the workspace dependencies installed. Prepare a fresh build from tracked files. Use a clean staging directory with no environment files. The following commands use the web source at HEAD and keep test tools outside the dependency manifests.

```powershell
$ErrorActionPreference = 'Stop'
$root = $PWD.Path
$qa = Join-Path $root 'out/phase6b'
$stage = Join-Path $qa 'source'
if (Test-Path -LiteralPath $stage) { throw 'Choose a fresh checkout or move the previous test build aside first' }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
git archive -o "$qa/source.tar" HEAD web/src web/public web/package.json web/next.config.ts web/tsconfig.json web/next-env.d.ts web/tailwind.config.js web/postcss.config.js backend/src/utils tsconfig.base.json
if ($LASTEXITCODE) { throw 'Source archive failed' }
tar.exe -xf "$qa/source.tar" -C $stage
if ($LASTEXITCODE) { throw 'Source extraction failed' }
if (Test-Path web/node_modules) { Copy-Item -LiteralPath web/node_modules -Destination "$stage/web/node_modules" -Recurse }
npm.cmd install --prefix "$qa/tools" --no-save --ignore-scripts --no-audit --no-fund playwright-core@1.64.0-alpha-1790635538000
if ($LASTEXITCODE) { throw 'Browser tool installation failed' }
$env:NEXT_TELEMETRY_DISABLED = '1'
$env:NEXT_PUBLIC_API_URL = '/api'
$env:DATABASE_URL = 'postgresql://local:test@127.0.0.1:1/bluewaste_test_build'
$env:DATABASE_URL_UNPOOLED = $env:DATABASE_URL
Push-Location "$stage/web"
try {
  & "$root/node_modules/.bin/next.cmd" build
  if ($LASTEXITCODE) { throw 'Test build failed' }
} finally { Pop-Location }
$env:NODE_PATH = "$qa/tools/node_modules"
$env:PHASE6_BROWSER = '1'
```

In the same shell, follow the [Phase 6A database and workflow commands](PHASE6A.md#repeating-the-test) with a **new empty loopback database**. Without the browser flag the workflow runs the Flutter restart and API checks with no browser dependency.

A successful run includes all three Chrome PASS lines and the 102-event stream check. The launcher uses fake accounts, a pre-graded report and a local image in place of Cloudinary. It does not use a real account, simulate an abrupt Android process kill or measure model accuracy. A physical phone with a pending queue and a labeled evaluation dataset remain separate verification needs.
