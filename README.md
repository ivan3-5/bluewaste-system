# BlueWaste System

BlueWaste is a GIS-enabled waste reporting and coastal cleanup scheduling system
for Panabo City. Citizens submit geolocated reports, LGU administrators review
them and assign cleanup work, and field workers record cleanup progress and proof.

- Backend API (Express + Prisma + PostgreSQL)
- Web app (Next.js)
- Mobile app (Flutter)
- Optional YOLO inference service (Gradio)

[Open the hosted BlueWaste web app](https://bluewaste-system-project.vercel.app/)

BlueWaste is delivered as a hybrid system. The browser portal provides all three
roles. The Android app provides Citizen and Field Worker access and uses the
same hosted API. The capstone submission package includes the Android APK and
the user manual, with installation instructions for evaluators.

## Features by role

| Role | Platforms | Features |
| --- | --- | --- |
| Citizen | Web and Android | Register and verify email, submit geolocated reports with photos, review photo analysis, follow report history and cleanup proof, browse the waste map, and receive live notifications. Android also supports on-device analysis and an offline report queue that syncs after reconnection. |
| Field worker | Web and Android | View assigned tasks and schedules, open route maps, start cleanup, upload completion photos, update task status, manage a profile, and receive live notifications. |
| LGU administrator | Web | Review reports and incidents, verify or reject reports, review AI classifications and suspected spam, manage reporting zones, assign workers and consolidate schedules, export combined reports, view analytics, manage users, search the activity log, and receive live notifications. |

All roles can recover forgotten passwords through verified email. Administrator-created
accounts receive temporary credentials by email and must change the password on
first sign-in. Cleanup progress connects the citizen report, LGU schedule, and
field worker's completion proof.

## System modules

| Module | Implemented workflows |
| --- | --- |
| Account access | Citizen registration and emailed verification code, role-based sign-in, administrator-created accounts with temporary credentials and mandatory first password change, forgot/reset password, profile settings, and web session expiry. |
| Citizen reporting | Geolocated reports with primary and additional photos, assisted waste classification and severity, optional anonymity, map browsing and filters, report status and photo history, and Android offline queuing and synchronization. |
| LGU decision support | Dashboard metrics, waste reports, status and severity, incident grouping, suspected spam review, reporting zones, cleanup scheduling and worker assignment, consolidated report generation and PDF export. |
| Field work | Assigned tasks and schedules, navigation to assigned reports, cleanup progress, completion photos, and role-specific alerts. |
| Administration | User management, account status, Citizen report history, Field Worker schedule history, and an LGU-only searchable, filterable audit trail. |
| Notifications | Role- and recipient-scoped workflow updates through authenticated server-sent events with a recovery fetch. The current source supports read, unread, and mark-all-as-read controls. |

## Technologies

| Layer | Stack |
| --- | --- |
| Web | Next.js 15, React, TypeScript, Tailwind CSS, Leaflet, FullCalendar, Chart.js |
| API and data | Node.js, Express, Prisma 6, PostgreSQL, JWT authentication |
| Android | Flutter, Dart, Riverpod, Hive, bundled YOLO model with TensorFlow Lite |
| Integrations | Cloudinary image storage, Brevo transactional email, optional hosted YOLO via Gradio or Gemini analysis, optional Upstash Redis |
| Hosting | Vercel for the web application and Express serverless entry point. Render configuration is provided for the optional Python/Gradio analyzer. |

## Project Structure

- `api/` provides the Vercel entry points for the Express service.
- `backend/` contains the API, authorization and workflow services, test suite, and Prisma schema, migrations, and seed.
- `web/` contains the Next.js Citizen, LGU Administrator, and Field Worker interfaces and web tests.
- `mobile_flutter/` contains the Flutter Android app, bundled detection model, offline queues, and Flutter tests.
- `yolo-fastapi-sample/` contains the optional Python/Gradio analyzer.

## Feature implementation

| Feature | Source |
| --- | --- |
| Real-time notifications and unread counts | [SSE controller](backend/src/controllers/notification.controller.ts), [web notification provider](web/src/contexts/LiveNotificationContext.tsx), [Android alerts](mobile_flutter/lib/src/features/notifications/) |
| Registration and email verification | [Verification service](backend/src/services/email-verification.service.ts), [authentication routes](backend/src/routes/auth.routes.ts) |
| Temporary password and first-login change | [User service](backend/src/services/user.service.ts), [authentication middleware](backend/src/middleware/auth.ts), [change-password page](web/src/app/change-password/page.tsx) |
| Forgot Password and Reset Password | [Reset service](backend/src/services/password-reset.service.ts), [web recovery page](web/src/app/forgot-password/page.tsx) |
| Branded transactional messages | [Email service](backend/src/services/email.service.ts) |
| Activity logs and connected notifications | [Activity log routes](backend/src/routes/activity-log.routes.ts), [activity log service](backend/src/services/activity-log.service.ts), [report lifecycle service](backend/src/services/report-crud.service.ts) |

## Prerequisites

- Node.js 20.19+ within 20.x or 22.12+ within 22.x for the application and test tools
- npm 9+
- PostgreSQL 14+
- Cloudinary account (for image upload in backend)
- Verified Brevo sender and API key for registration, invitations, and password recovery
- Flutter with Dart 3.8 or newer within 3.x, JDK 17, Android SDK, and an Android emulator or device for the mobile app. Use `flutter doctor` to check the Android toolchain.
- Python 3.10 for the optional local Gradio analyzer

For system users, use a current JavaScript-enabled browser or an Android 7.0
(API 24) or newer device. Use an internet connection for sign-in, maps, and report
synchronization. A camera or photo library is needed to attach evidence. LGU
administrators use the web portal.

## 1) Install Dependencies

From the repository root:

```bash
npm ci
```

## 2) Configure Environment Variables

Create environment files from the examples:

### PowerShell (Windows)

```powershell
Copy-Item backend/.env.example backend/.env
Copy-Item web/.env.example web/.env.local
```

### Bash (macOS/Linux)

```bash
cp backend/.env.example backend/.env
cp web/.env.example web/.env.local
```

Create a local PostgreSQL database named `bluewaste`, or substitute the name of
your dedicated development database in all connection strings. Set the credentials
and integration keys in these local files, and keep them outside the repository.
For a local PostgreSQL installation with the default administrative user, you can
create the empty database with `createdb -h localhost -U postgres bluewaste`.

### Backend env (`backend/.env`)

```dotenv
DATABASE_URL="postgresql://postgres:local-password@localhost:5432/bluewaste?schema=public"
JWT_SECRET="replace-with-a-long-random-secret"
REFRESH_TOKEN_SECRET="replace-with-another-long-random-secret"
CLOUDINARY_CLOUD_NAME="your-cloudinary-cloud-name"
CLOUDINARY_API_KEY="your-cloudinary-api-key"
CLOUDINARY_API_SECRET="your-cloudinary-api-secret"
BREVO_API_KEY="your-brevo-api-key"
BREVO_SENDER_EMAIL="verified-sender@your-domain.example"
BREVO_SENDER_NAME="BlueWaste"
PORT="5000"
NODE_ENV="development"
WEB_URL="http://localhost:3000"
MOBILE_URL="http://localhost:8081"
ALLOWED_ORIGINS="http://localhost:19006,http://127.0.0.1:19006"
```

New registrations receive a six-digit email verification code through Brevo
Transactional Email. Verify the sender address/domain in Brevo and configure
`BREVO_API_KEY` and `BREVO_SENDER_EMAIL` in the backend environment. Codes expire
after 10 minutes, allow five attempts, and can be resent once per minute. Accounts
that existed before the email-verification migration remain verified.

### Web env (`web/.env.local`)

```dotenv
DATABASE_URL="postgresql://postgres:local-password@localhost:5432/bluewaste?schema=public"
NEXT_PUBLIC_API_URL="http://localhost:5000/api"
BACKEND_API_URL="http://localhost:5000/api"
USE_GEMINI="false"
YOLO_API_URL="https://ishuualt-bluewaste-yolo26.hf.space/analyze"
GEMINI_API_KEY="your-gemini-api-key"
```

The web server reads these settings from `web/.env.local` locally or from the
web deployment's environment in production. Point the web and backend at the
same database. For managed PostgreSQL, use the pooled connection string as
`DATABASE_URL` for each server. Supply the direct URL as `DATABASE_URL` only
in the migration job. Keep connection strings server-side. `USE_GEMINI=false` (the default)
uses `YOLO_API_URL`; set it to `true` to use Gemini and configure
`GEMINI_API_KEY` (and optionally `GEMINI_MODEL`). Restart the web server after
changing them. The backend's separate background analysis has its own
`YOLO_API_URL` and `USE_GEMINI` settings. Set `USE_GEMINI` to the same value
in both deployments. When it is `true`, the backend sends unanalyzed report
images to the web analysis service at `WEB_URL`; set `WEB_URL` to the web
deployment's origin and configure Gemini on the web deployment. Existing
analyzed reports are not reanalyzed.

When `YOLO_API_URL` points to a Hugging Face Space, set `HF_TOKEN` on the web
and backend servers to use the token owner's ZeroGPU quota. Use a token with
read access to the Space and store it as a server-side secret. Cloud-mode
mobile requests use the web server's credentials.

The Space runs one YOLO request at a time across its three endpoints. Its
optional Space variables are `YOLO_QUEUE_MAX_SIZE` (10 waiting requests by
default) and `YOLO_GPU_DURATION_SECONDS` (25 seconds per GPU call by default).
The application allows up to 120 seconds per photo for submission, queueing,
and inference. The web analysis routes request a 180-second function duration,
so the deployment must support that limit. Mobile cloud analysis waits up to
190 seconds for a response.

### Mobile runtime config (Flutter)

From `mobile_flutter`, set the API URL when running on an Android emulator
against the backend on your development computer. `10.0.2.2` is the emulator's
address for that computer.

```bash
flutter pub get
flutter run --dart-define=API_BASE_URL=http://10.0.2.2:5000/api
```

On a physical device, use an HTTPS endpoint reachable from the device. The
Android app supports citizen and field-worker workflows. LGU administrators
sign in through the web portal. Override the default hosted sign-in link with
`--dart-define=WEB_PORTAL_URL=<browser-sign-in-url>` when testing another deployment.

Flutter uses its on-device YOLO model by default. To use the server-selected
provider instead, add `--dart-define=USE_GEMINI=true`; this legacy flag selects
cloud analysis, while the web server's `USE_GEMINI` decides whether that cloud
analysis uses Gemini or hosted YOLO. The flag must be set at build/run time.
If the backend and web servers run separately, set `ANALYSIS_API_BASE_URL`
to the web server's API base, such as
`--dart-define=ANALYSIS_API_BASE_URL=http://10.0.2.2:3000/api` on the emulator.

## 3) Prepare Database

Both workspaces use `@prisma/client` generated from `backend/prisma/schema.prisma`.
Build from the repository root with both workspaces available. Apply
`20261215010000_stabilize_cleanup_workflow` before starting the updated API or web
server. Older clients do not record proof ownership. Stop processes using
the Prisma engine before regenerating on Windows.

The [Phase 2 verification guide](docs/PHASE2.md) covers the workflow rules,
data preserved by the migration and a disposable PostgreSQL test.

Apply the committed Prisma migrations from the repository root against the
database configured in `backend/.env`:

```bash
npm exec --workspace=backend -- prisma migrate deploy
npm exec --workspace=backend -- prisma migrate status
```

For local schema development, `npm run db:migrate` runs `prisma migrate dev`.
Use `migrate deploy` with the provider's direct connection string when applying
the committed migrations to a deployed database. After migrating a local database,
seed its development accounts as needed:

```bash
npm run db:seed
```

Before seeding, set the three seed password env vars in `backend/.env` (they are
**never** hardcoded in source and the seed will abort if they are missing):

```dotenv
SEED_ADMIN_PASSWORD="<choose-a-local-admin-password>"
SEED_WORKER_PASSWORD="<choose-a-local-worker-password>"
SEED_CITIZEN_PASSWORD="<choose-a-local-citizen-password>"
```

Seed accounts (passwords are whatever you set above):

- Admin:   `admin@bluewaste.ph`
- Workers: `worker1-4@bluewaste.ph`
- Citizen: `citizen@bluewaste.ph`

Use these seed accounts on a dedicated local development database. For hosted
evaluation, provision separate accounts in the evaluation environment and share
their credentials privately through the LMS. The seed command updates users
matching its sample addresses and is intended for disposable data.

The [Prisma schema](backend/prisma/schema.prisma) and
[migrations](backend/prisma/migrations) define users and verification/reset records,
web sessions, reports, images, status history, notifications, activity logs,
reporting zones, incidents, schedules, and worker assignments. The
[DBML diagram](erd-bluewaste-system.dbml) is a project reference.

## 4) Run the Apps

Use separate terminals.

Backend API:

```bash
npm run backend:dev
```

Check `http://localhost:5000/api/health` after startup.

Web app:

```bash
npm run web:dev
```

Open `http://localhost:3000` and use a seeded account for the desired role.

For Android against the local backend, follow the mobile runtime configuration
above. To run Android against the hosted API instead, use this root command:

```bash
npm run mobile:run:android
```

## Optional: Run YOLO Locally

```bash
cd yolo-fastapi-sample
python -m venv .venv
```

PowerShell:

```powershell
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
$env:GRADIO_SERVER_PORT = "8000"
.\.venv\Scripts\python.exe app.py
```

Bash (macOS/Linux):

```bash
.venv/bin/python -m pip install -r requirements.txt
GRADIO_SERVER_PORT=8000 .venv/bin/python app.py
```

Open `http://127.0.0.1:8000` to try the analyzer. To use it inside BlueWaste,
set `USE_GEMINI=false` and
`YOLO_API_URL=http://127.0.0.1:8000/gradio_api/call/analyze` on the web and backend
servers. For a self-hosted deployment, use the same named endpoint path on its
HTTPS origin. See the [analyzer README](yolo-fastapi-sample/README.md) for API details.

## Publishing an Updated YOLO Model

After replacing `yolo-fastapi-sample/weights/best.pt`, run one command from the repo root to publish it everywhere:

```bash
pip install "ultralytics[export-litert]" huggingface_hub
hf auth login                     # one-time; the token is saved locally
python publish_model.py
```

The script:

1. Exports `yolo-fastapi-sample/weights/best.pt` to LiteRT/TFLite (FP32, 640×640) and writes `yolo-fastapi-sample/weights/best.tflite`.
2. Copies it to `mobile_flutter/assets/models/best.tflite` for offline use in the app.
3. Uploads the whole `yolo-fastapi-sample/` folder to Hugging Face (`ishuualt/bluewaste-yolo26`, Space). Files matching `.venv/`, `__pycache__/`, `runs/`, `datasets/`, `logs/`, and `.env*` are skipped.

Options:

| Flag | Description |
|---|---|
| `--repo-id owner/name` | Target repo (default `ishuualt/bluewaste-yolo26`) |
| `--repo-type space\|model\|dataset` | Repo type (default `space`) |
| `--skip-export` | Upload only, without re-exporting |
| `--skip-upload` | Export and copy to Flutter only |
| `--skip-flutter` | Skip copying into `mobile_flutter/` |
| `--dry-run` | List the files that would be uploaded and exit |

After the script runs, rebuild the app with `cd mobile_flutter && flutter clean && flutter run`. Assets are bundled at build time, so a hot reload won't pick up the new model.

## Useful Commands

From root:

```bash
npm run backend:typecheck
npm run web:typecheck
npm run mobile:typecheck
npm run mobile:run:android
npm run backend:build
npm run web:build
npm run db:studio
npm run test --workspace=backend
npm exec --workspace=web -- vitest run
```

Run `flutter test` from `mobile_flutter` for the client test suite. Use the
[API health route](https://bluewaste-system-project.vercel.app/api/health)
to check public reachability before exercising authenticated workflows.

## Deployment Notes

- `vercel.json` routes the configured AI and dashboard endpoints to Next.js and the remaining API routes to the Express serverless entry point.
- In production, set environment variables in your hosting provider (Vercel, Render, etc.).
- Build the Android APK from `mobile_flutter`:

  ```bash
  flutter build apk --release --dart-define=API_BASE_URL=https://bluewaste-system-project.vercel.app/api --dart-define=WEB_PORTAL_URL=https://bluewaste-system-project.vercel.app/login
  ```

  The output is `mobile_flutter/build/app/outputs/flutter-apk/app-release.apk`.
  Run the command with its default dependency step so Flutter generates the
  release plugin registrant. Install the resulting file on an emulator or device
  and verify it reaches the sign-in screen before distributing it.
  The current Gradle release build uses the debug signing configuration. For
  capstone sideloading, verify installation with the distributed APK and keep
  any separate distribution signing keys outside Git.
- The web app's home page can link to published APK, manual, and demo files through the optional
  `NEXT_PUBLIC_ANDROID_APK_URL`, `NEXT_PUBLIC_USER_MANUAL_URL`, and
  `NEXT_PUBLIC_DEMO_VIDEO_URL` build-time settings. `NEXT_PUBLIC_SUPPORT_URL`
  sets the support link.

## Feature Documentation

- **Activity Log**: See [docs/ACTIVITY_LOG.md](docs/ACTIVITY_LOG.md) for the database schema, tracked events, RBAC-restricted API endpoints, and admin dashboard UI.

## Development team

- Ivan T. Adcan, Documentarian
- Joey L. Allonar, System Analyst
- Charls L. Rebaja, Programmer

Institute of Computing, Davao del Norte State College.
