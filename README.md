# Cozytrack

Cozytrack is a self-hosted podcast recording studio built for local-first audio capture. Each participant records their own microphone in the browser, hears the room through LiveKit, and uploads separate WebM/Opus tracks to S3-compatible storage for later mixing.

The product goal is simple: make it obvious what people are recording before the session is over. Product planning and future work are tracked in [GitHub Issues](https://github.com/pashafateev/cozytrack/issues).

## What Works Today

- Host sign-in with a single operator password.
- Host-created recording sessions and a dashboard of past sessions.
- Guest invite links scoped to one session.
- Live audio preview through LiveKit.
- Local microphone recording through the browser's native MediaRecorder.
- VU meters, clipping indicators, mic monitoring, built-in mic warnings, and a mobile-browser warning.
- Host-controlled start/stop; guests follow the host's recording lifecycle.
- Chunked direct-to-S3 uploads through presigned URLs, plus browser-local recording backup for retry/recovery.
- Session finalization once all tracks are complete, with per-track downloads.
- Download All Tracks bundles completed, available tracks into one ZIP in the browser.
- External ingest endpoints for downstream tools such as podline's `pod ct-ingest`.
- Cleanup scripts for processed sessions and orphaned S3 prefixes.

### Bulk track downloads

On a saved session, **Download All Tracks** downloads a ZIP with one recording per
completed, available track. Unfinished and failed tracks, tracks without a recording
key, and purged recordings are excluded; the page shows when only some tracks are
available. Files are numbered and named for the participant, so repeated names or
multiple takes remain distinct. If any selected recording cannot be fetched, the
download fails rather than saving a silently incomplete ZIP.

Audio is fetched directly from S3 using the existing host-only download API for
authorization. The browser assembles the archive locally without recompressing the
recordings or proxying audio through the app server. Keep the session page open
until preparation finishes. The resulting archive is held as a browser Blob before
the download starts, so very large sessions may exceed browser storage or memory
limits; individual track downloads remain available.

## Architecture

```text
Browser
  Local mic -> MediaRecorder -> IndexedDB backup -> presigned S3 uploads
  Live preview <-> LiveKit room
  Studio UI <-> Next.js API routes

Next.js app
  Auth cookies and invite tokens
  LiveKit token minting
  Session, track, upload, finalize, recovery, and ingest APIs

Storage and services
  PostgreSQL: session and track metadata
  S3 or MinIO: WebM/Opus recording objects and chunk backups
  LiveKit + Redis: live audio room infrastructure
```

Recording audio does not need to pass through the app server. The server authorizes uploads, stores metadata, and can attempt recovery from already-uploaded objects if a browser exits at the wrong time.

### Hosting and runtime boundaries

- Vercel hosts the Next.js UI and API control plane: authentication, token
  minting, session metadata, upload authorization, finalization, and ingest
  coordination.
- LiveKit carries realtime room audio, while recording uploads and downloads go
  directly between browsers or downstream tools and S3 through presigned URLs.
  Routine media bytes must not be proxied through the Next.js app.
- Finalize recovery is the current exception: it can read orphaned chunks from
  S3 and materialize a logical track inline. That path reserves a 300-second
  function window, reads at most eight chunks concurrently, and caps stitch
  input at 512 MiB.
- New media workloads such as waveform extraction, bulk archive creation,
  aligned-stem generation, or drift correction should not be added
  synchronously to request handlers. When one of those workloads becomes
  active—or inline recovery exceeds its duration or resource limits—move the
  media work behind a durable job/worker while keeping Vercel as the web and
  control plane.

## Tech Stack

- **Next.js 15** with App Router and TypeScript
- **React 19**
- **LiveKit** for live room audio
- **MediaRecorder** (native) for browser-local recording
- **PostgreSQL** with **Prisma**
- **S3-compatible storage**: AWS S3 in production or MinIO locally
- **Tailwind CSS**
- **Docker Compose** for local LiveKit, Redis, Postgres, MinIO, and tooling

## Experimental native guest client

The separate [mobile prototype](mobile/README.md) targets Android guests joining
an existing desktop-hosted studio. It is **not production mobile recording
support**: it is a pilot, tested on one Galaxy A15. See the
[OpenSpec evidence](openspec/changes/add-mobile-guest-client/evidence.md) before
building or testing it. The browser studio and host workflow are unchanged.

## Quick Start

### Prerequisites

- Node.js 20.19+ or 22.12+
- Docker and Docker Compose
- An AWS S3 bucket only when you are not using the default local MinIO flow

### Local Setup

```bash
git clone <repo-url>
cd cozytrack
npm install
cp .env.example .env.local
```

Set these required values in `.env.local`:

```env
AUTH_SECRET=<32+ character random string>
HOST_PASSWORD=<12+ character host password>
```

Generate them with commands like:

```bash
openssl rand -hex 32
openssl rand -hex 24
```

Start the fully local stack:

```bash
npm run dev:local
```

`dev:local` starts Docker services with the local MinIO profile, creates the bucket, pushes the Prisma schema, and starts Next.js on port `3001`. It always overrides storage settings to use local MinIO, even if `.env.local` contains cloud-backed S3 values.

Local development and CI build MinIO and its bucket setup client from pinned upstream source in `docker/minio/Dockerfile`. The first build takes a few minutes; Docker caches it for subsequent runs.

Open [http://localhost:3001](http://localhost:3001), sign in with `HOST_PASSWORD`, then create a session.

The MinIO console is available at [http://localhost:9001](http://localhost:9001) with the `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` values from `.env.local` or `.env.example`.

### Local Reset

Use this when you want a clean local slate:

```bash
npm run reset:local
```

This starts local Docker services if needed, resets the Prisma database, and empties the configured local/dev/test bucket. The reset script refuses to run unless `S3_BUCKET_NAME` contains `dev`, `local`, or `test`.

To reset everything and immediately start the app:

```bash
npm run init:local
```

## Cloud-Backed S3 Development

The example environment targets local MinIO:

```env
S3_BUCKET_NAME=cozytrack-local
S3_ENDPOINT=http://localhost:9000
S3_FORCE_PATH_STYLE=true
AWS_ACCESS_KEY_ID=minioadmin
AWS_SECRET_ACCESS_KEY=minioadmin
```

To test against real AWS S3:

1. Set `S3_BUCKET_NAME` to your dev bucket.
2. Clear `S3_ENDPOINT` and `S3_FORCE_PATH_STYLE`.
3. Replace the local fake AWS credentials with real credentials, or remove them and rely on your local AWS profile.
4. Start services and the app:

   ```bash
   docker compose up -d
   npm run db:push
   npm run dev
   ```

`npm run dev` checks AWS auth before starting when no custom S3 endpoint is configured. Reauthenticate with `aws login` if the current AWS session is expired.

Bucket CORS setup for real S3 lives in [infra/README.md](infra/README.md).

## Recording Flow

1. The host signs in at `/signin`.
2. The host creates a session from `/` or opens one from `/dashboard`.
3. The host can generate a guest invite link from the studio or session detail view.
4. A guest opens `/join/<token>`, enters their name, and receives a session-scoped cookie.
5. Participants join `/studio/<sessionId>` and select a microphone.
6. Cozytrack shows local and remote levels, warns on built-in mics, and lets participants monitor their own mic.
7. The host starts recording. Guests receive the start event through the transport layer and begin recording locally.
8. Each browser uploads chunks while recording and writes a browser-local backup.
9. The host stops recording, then clicks **Finish recording**.
10. `POST /api/sessions/:id/finalize` marks the session ready once every track is complete.

Finalize is idempotent. If uploads are still pending, it returns `409` with the pending tracks and the studio keeps polling. During finalize, the server also attempts best-effort recovery for stuck tracks by checking for final `recording.webm` objects or stitching uploaded chunks.

### Upload diagnostics

Use **More options → Download diagnostics** in the studio, or **Download
diagnostics** on the finished session page, to export upload history for that
session from the current browser. Guests can export their own browser's history
from the studio. The JSON contains diagnostic events, not audio. It does not
fetch other participants' browser histories or recover a recording.

History is stored separately from the audio backup and remains available after
a successful upload clears that backup. The browser retains up to 300 events
from the last seven days; clearing site data or browser storage eviction can
remove them sooner. When persistent storage is unavailable, only the current
page's in-memory history is available. Export an incident promptly from the
browser that experienced it.

For server correlation, open the Vercel project's **Logs**, select the relevant
environment and time window, search for **`[UPLOAD]`**, then narrow by
`sessionId`, `trackId`, or `attemptId` from the exported JSON. Log records with
`source: "server"` describe server observations; `source: "browser"` records
contain reports received from a browser. The event's `at` is its original
timestamp, while `receivedAt` is the server receipt timestamp, both in UTC epoch
milliseconds. Browser clocks can differ and offline reports can arrive late;
correlate by IDs before comparing timestamps. Availability of Vercel logs depends
on the project's log retention settings.

Reporting is best effort and uses authenticated, bounded requests. A missing
server log does not prove an operation never happened: offline events and early
presign failures may exist only locally. Undelivered events are retried when the
browser comes online or another upload event is recorded, without an automatic
retry loop. Diagnostic history and log payloads exclude audio, credentials,
recording tokens, signed URLs, participant names, and raw error messages.
A generic `network` failure identifies the failed stage;
it cannot identify which network intermediary reset the connection.

Read outcomes separately: a successful PUT (for example, HTTP `200`), an
accepted create-only PUT returning `412` (`already_exists`), and an HTTP `200`
from `/api/upload/complete` describe different observations. For completion,
inspect `trackStatus` and server materialization events as well. None of these
alone verifies the stored bytes or proves recording completeness. Diagnostics
improve incident evidence; they do not fix connection resets or change audio
recovery guarantees.

To check the flow manually in a local test session:

1. Record a short clip, block the S3/MinIO host in browser developer tools, then
   stop recording. Keep the app server reachable so the stop can complete.
2. Disconnect the browser's network, export diagnostics while offline, and
   confirm the failed upload stage remains in the JSON. Use the separate local
   audio backup controls for audio recovery.
3. Reconnect, remove the storage-host block, and retry the local upload. Confirm
   later diagnostic delivery in
   `[UPLOAD]` logs, then export again and check that the original failure and
   retry history remain even after the audio backup panel disappears.

## Auth Model

Cozytrack is intentionally locked down:

- **Host**: signs in with `HOST_PASSWORD`, can create sessions, see the dashboard, download tracks, and mint invite links. The host cookie lasts 7 days.
- **Guest**: joins through a signed invite URL, gets a cookie scoped to one session, and can access only that studio/session metadata path. Invite tokens expire after 48 hours; guest sessions last 12 hours.
- **Recording upload token**: short-lived, track-scoped token used so active recordings can finish upload if cookies age out mid-session.
- **Ingest API key**: `/api/ingest/*` is separate from host/guest cookies and is gated by `COZYTRACK_API_KEY`, except for local development requests from loopback addresses.

Tokens are HS256 JWTs signed with `AUTH_SECRET`. The long-term auth direction is podflow-as-IdP; the JWT primitive is expected to remain while the issuer changes.

## External Ingest And Cleanup

Downstream processors can discover and download ready sessions through `/api/ingest/*` with:

```http
X-API-Key: <COZYTRACK_API_KEY>
```

`GET /api/ingest/sessions/:id` returns the session with its track rows. Each
track also carries `segmentCount` and `segments`, one entry per recorder run
(a reconnect starts a new segment), in order:

| Field | Source | Meaning |
| --- | --- | --- |
| `id`, `segmentIndex`, `status` | server | Segment identity and state. |
| `startedAt` | server | When the segment row was created (its first presign). Close to, but not, the instant capture began. |
| `completedAt` | server | When the segment completed. |
| `durationMs` | browser | Wall-clock duration reported at completion. |
| `recoveredFromChunks` | server | `true` when server-side recovery rebuilt the segment's audio from uploaded chunk parts. Such a segment may have gaps and carries no measured duration or drift figures. |
| `captureWallDurationMs` | browser | `performance.now()` time from recorder start to stop request. |
| `encodedMediaDurationMs` | server | Media duration measured from the stored file: last packet pts + duration, minus first packet pts. |
| `driftPpm` | browser | Drift of the encoded media timeline against `performance.now()`, in parts per million. Negative means the recording runs short of real time. |
| `driftStdErrPpm` | browser | Uncertainty of `driftPpm`: the fit's standard error combined with its full disagreement with `driftEndpointPpm`. Large on short takes. `null` when there is no `driftEndpointPpm` to check the fit against; treat that as not confident. |
| `driftSampleCount`, `driftSpanMs` | browser | Recorder chunks used in the drift fit, and the capture time they span. |
| `driftEndpointPpm` | browser | Independent cross-check: total media captured against total capture time, in ppm. Coarse on short takes, but unaffected by late chunk delivery, which can masquerade as drift in the fit. |
| `recorderUserAgent` | browser | User agent of the recording browser. |
| `encoderFamily` | server | `chrome`, `webkit`, `firefox` or `ffmpeg`, from the file's muxer tag, else the user agent. |

Three track fields say how far its audio can be trusted to be whole:

| Field | Meaning |
| --- | --- |
| `partial` | `true` when audio is known to be missing. |
| `rebuiltFromChunks` | `true` while any segment's audio is a rebuild from uploaded pieces. It may stop early: the server knows which pieces arrived, not how many there were. Turns `false` if the recorder's full recording arrives later and replaces it. |
| `replacedAfterFinalizeAt` | Set when such a full recording arrived after the session was finalized. A copy ingested before this time holds the shorter audio and should be ingested again. |

Cozytrack only measures; it never resamples or edits source media. To correct
a drifting track downstream, stretch it by `1 / (1 + driftPpm / 1e6)`, and
only when `driftPpm` is large against `driftStdErrPpm`. For a further check
that does not rely on the browser's drift figures at all, compare
`encodedMediaDurationMs` with `captureWallDurationMs`. Any field can be
`null`: older recordings, segments completed by server-side recovery, and
takes shorter than three recorder chunks have no drift figure. Browser-sourced
values are client reports, validated for shape and range but not otherwise
trusted.

After a session has been processed, raw recording files can be purged:

```http
POST /api/ingest/sessions/:id/purge-files
X-API-Key: <COZYTRACK_API_KEY>
```

`npm run test:browser` starts the local Docker services, provisions a local
MinIO bucket, pushes the Prisma schema, starts Next.js on port 3101, signs in
as the host with test-only credentials, records with Chromium's fake
microphone, and verifies a complete track row plus a non-empty
`recording.webm` object in MinIO.

Use dry-run cleanup scripts before deleting anything:

```bash
npm run purge:ready -- --base-url https://<app-host>
npm run purge:orphans
```

`purge:ready` finds ready DB sessions with unpurged tracks and calls the purge endpoint when rerun with `--yes`. `purge:orphans` compares S3 `sessions/<id>/` prefixes against DB session rows and deletes only S3-only prefixes when rerun with `--yes`. For bucket names that do not include `dev`, `local`, or `test`, orphan deletion also requires `--allow-production-bucket`.

Both scripts load `.env` and `.env.local`. `purge:ready` needs DB access plus `COZYTRACK_API_KEY` and `--base-url` or `COZYTRACK_PURGE_BASE_URL` when using `--yes`. `purge:orphans` needs DB access plus the S3 environment variables.

## Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `DATABASE_URL` | Runtime PostgreSQL connection string. | `postgresql://cozytrack:cozytrack@localhost:5433/cozytrack` |
| `DIRECT_DATABASE_URL` | Direct PostgreSQL connection for Prisma migrations and schema pushes. Locally this can match `DATABASE_URL`. | `postgresql://cozytrack:cozytrack@localhost:5433/cozytrack` |
| `LIVEKIT_API_KEY` | LiveKit API key. | `devkey` |
| `LIVEKIT_API_SECRET` | LiveKit API secret. | `cozytrack-local-livekit-secret-32` |
| `LIVEKIT_URL` | Server-side LiveKit URL. | `ws://localhost:7880` |
| `NEXT_PUBLIC_LIVEKIT_URL` | Client-side LiveKit URL. | `ws://localhost:7880` |
| `AWS_ACCESS_KEY_ID` | AWS-compatible access key. Defaults to local MinIO credentials. | `minioadmin` |
| `AWS_SECRET_ACCESS_KEY` | AWS-compatible secret key. Defaults to local MinIO credentials. | `minioadmin` |
| `AWS_REGION` | S3 signing region. `npm run dev:local` uses `LOCAL_AWS_REGION` instead. | `us-east-1` |
| `LOCAL_AWS_REGION` | Local-only signing region override for `npm run dev:local`. | `us-east-1` |
| `S3_BUCKET_NAME` | S3-compatible bucket for recordings. | `cozytrack-local` |
| `S3_ENDPOINT` | Optional S3-compatible endpoint. Set for MinIO; leave empty for AWS S3. | `http://localhost:9000` |
| `S3_FORCE_PATH_STYLE` | Forces path-style S3 URLs for MinIO and other local endpoints. | `true` |
| `LOCAL_S3_BUCKET_NAME` | Optional local-only bucket override used by `npm run dev:local`. | `cozytrack-local` |
| `MINIO_ROOT_USER` | Local MinIO console/API user. | `minioadmin` |
| `MINIO_ROOT_PASSWORD` | Local MinIO console/API password. | `minioadmin` |
| `MINIO_API_CORS_ALLOW_ORIGIN` | Comma-separated origins allowed by local MinIO. | local app/test origins |
| `AUTH_SECRET` | 32+ character secret for host, guest, invite, and upload JWTs. | required |
| `HOST_PASSWORD` | Host sign-in password. Minimum 12 characters. | required |
| `COZYTRACK_API_KEY` | Shared secret checked against `X-API-Key` on `/api/ingest/*`. | required outside loopback dev |

## Testing

Fast validation:

```bash
npm test
npm run typecheck
```

Run integration tests when local Postgres and S3-compatible storage are available:

```bash
COZYTRACK_INTEGRATION_TEST=1 npm run test:integration
```

Browser recording smoke test:

```bash
npx playwright install chromium
npm run test:browser
```

`npm run test:browser` starts local Docker services, provisions MinIO, pushes the Prisma schema, starts Next.js on port `3101`, signs in as the host with test-only credentials, records with Chromium's fake microphone, and verifies a complete track row plus a non-empty `recording.webm` object in MinIO.

```bash
npm run test:recorder-browser
```

`npm run test:recorder-browser` needs no services. It drives `src/lib/recorder.ts` in Chromium and WebKit against a synthetic tone, stops at several points inside the 5 s timeslice, and checks that the decoded duration of the final file is within 200 ms of the measured capture time. Install the browsers once with `npx playwright install chromium webkit`.

## Project Map

```text
src/app/
  api/auth/                 Host sign-in, sign-out, invite acceptance, current principal
  api/sessions/             Session CRUD, invite minting, finalization
  api/upload/               Presign and completion endpoints for recording uploads
  api/tracks/               Browser-facing track download
  api/ingest/               External-consumer session and track APIs
  api/admin/                Recovery-oriented admin endpoint
  dashboard/                Host session list
  join/[token]/             Guest invite acceptance
  session/[id]/             Host session detail and track downloads
  signin/                   Host sign-in page
  studio/[id]/              Recording studio

src/lib/
  auth.ts                   Host, guest, invite, and upload JWT helpers
  recorder.ts               MediaRecorder wrapper
  recording-backup*.ts      Browser backup and retry upload support
  recovery.ts               Server-side stuck-track recovery
  s3.ts                     S3/MinIO client and object-key helpers
  transport/                LiveKit-backed transport abstraction
  upload.ts                 Client upload helpers

prisma/schema.prisma        Session and Track models
scripts/                    Local dev, reset, smoke test, and cleanup scripts
infra/                      S3 CORS setup files
```

## Deployment Notes

- `npm run build` builds the app locally.
- `npm run vercel-build` runs `prisma migrate deploy` only for Vercel production builds, then builds Next.js.
- Production S3 buckets need the CORS policy documented in [infra/README.md](infra/README.md).
- Production must set `AUTH_SECRET`, `HOST_PASSWORD`, `COZYTRACK_API_KEY`, `DATABASE_URL`, `DIRECT_DATABASE_URL`, LiveKit credentials, and S3 credentials.
