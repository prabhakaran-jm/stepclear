# StepClear — AI Doorway Accessibility Agent

StepClear flags potential visible obstructions on the walking or wheelchair route to a front door. It uses a frame from a Ring camera, Amazon Bedrock object detection and a deterministic route-overlap check. A person then acknowledges and resolves each finding. The AI never declares a route safe.

Built for the Amazon Developer Hackathon 2026: Ring track, AWS Builder mini challenge.

## The problem

A parcel, bin, bike or snow pile left on a path is a nuisance for most people. For a wheelchair user, someone with a walker or a blind resident it can block the only way out of the home, or cause a fall. Doorbell cameras already watch that path, but they alert on motion, not on whether the route is passable.

**Target users:** residents with mobility or vision impairments, their carers and family, and building or property managers responsible for step-free access.

## Why Ring

The Ring doorbell or entrance camera is the device that already sees the doorway route. StepClear uses the Ring Partner API's live view (WHEP/WebRTC) to take a current frame on demand. Using an existing camera means no new hardware.

## How it works

```
Ring camera ──WHEP/WebRTC──▶ Browser: live video ─▶ 1 Capture frame (JPEG, in memory)
   (via this app's server;                         ─▶ 2 Mark accessible route (polygon, saved locally)
    token stays server-side)                       ─▶ 3 Click "Analyse" (explicit consent)
                                                          │ JPEG + route
                                                          ▼
                              Next.js server route /api/analyze (127.0.0.1 only)
                                ├─ validates JPEG, size, route, device
                                ├─ Amazon Bedrock Converse ── JPEG + detection prompt only ──▶ Nova 2 Lite
                                │                         ◀── objects + boxes (0–1000 grid) ──┘
                                ├─ strict schema check of the model reply
                                └─ deterministic box ∩ route-polygon geometry ─▶ status
                                                          │
Browser ◀─ status, boxes drawn on the frame, evidence ────┘
   └─ 4 Human review: acknowledge → resolve (person-attested or demo-only) → optional recheck on a new frame
```

| Stage | What happens | Where |
|---|---|---|
| **Ring integration** | Live view over the Ring Partner API WHEP endpoint. The server creates and deletes WHEP sessions, and the browser only gets an opaque session ID. | `app/api/ring/stream/route.ts`, `app/hooks/useWebRTCStream.ts` |
| **Frame capture** | The current decoded video frame is copied to a JPEG in browser memory. | `app/page.tsx` |
| **Accessible route** | The user draws a 3–8 point polygon, which is validated (no self-crossing, minimum area) and stored as normalised coordinates. | `lib/zone.ts`, `app/components/RouteZoneEditor.tsx` |
| **Bedrock detection** | Amazon Nova 2 Lite through the Bedrock Converse API (AWS SDK for JavaScript v3), US geo inference profile `us.amazon.nova-2-lite-v1:0`. It returns only object labels, bounding boxes, confidence and short evidence. The route is never sent to the model. | `app/api/analyze/route.ts`, `lib/analysis.ts` |
| **Deterministic assessment** | Code, not the model, decides overlap. It computes box ∩ route-polygon area in pixels (Sutherland–Hodgman clipping) and adds a 2% edge margin. Poor images and unreliable boxes give **Uncertain**, never a clear result. | `lib/obstruction.ts` |
| **Human review** | Acknowledge, then resolve either as person-attested removal or as a clearly labelled demo simulation. An optional recheck must use a newly captured frame. A timeline survives reload. | `lib/review.ts`, `app/components/ReviewPanel.tsx` |

The outcomes are **Potential obstruction**, **Uncertain** and **No visible obstruction detected in this frame**. Every outcome is a camera-based assessment that a person must check. Details follow in [Mark an accessible route](#mark-an-accessible-route-stepclear), [Analyse the route with Amazon Bedrock](#analyse-the-route-with-amazon-bedrock-stepclear) and [Review and resolve a finding](#review-and-resolve-a-finding-stepclear).

## Run it yourself (judges and reviewers)

You need your **own** credentials. None are included in this repository, and none of the author's can be used.

| Prerequisite | Used for | Required? |
|---|---|---|
| Node.js 24 (verified on 24.18). Unit tests use Node's built-in TypeScript type stripping. | App, tests | Yes |
| A Ring Developer Playground access token ([generate one](https://developer.amazon.com/ring/console/playground); it expires after about 30 minutes) | Live stream and frame capture | Yes |
| An AWS account where Amazon Bedrock can invoke Nova 2 Lite in `us-east-1`, plus a named AWS CLI profile (IAM Identity Center/SSO recommended) | The Analyse step only | Optional; without it, Analyse shows a clear configuration error |

```bash
git clone <this repository> stepclear && cd stepclear
npm ci
cp .env.example .env.local
# edit .env.local: set RING_ACCESS_TOKEN=<your Playground token>
#   and, for Bedrock analysis, STEPCLEAR_AWS_PROFILE=<your profile name>
aws sso login --profile <your profile name>   # only for the Analyse step
npm run dev                                    # serves http://127.0.0.1:3000 only
npm test                                       # 82 offline unit tests, no credentials or network needed
```

Then open `http://127.0.0.1:3000` and follow the on-screen steps 1–5. The least-privilege IAM policy for the Bedrock profile is in [AWS setup](#aws-setup). Each Analyse click is one billable Bedrock request. The server allows one request at a time, with a 10-second cooldown.

## Security and privacy

- **Ring token:** stays on the server. Ring API calls use timeouts and never follow redirects.
- **AWS identity:** the server uses only the profile named in `STEPCLEAR_AWS_PROFILE`, through `fromIni`. It ignores `AWS_PROFILE`, never falls back to another identity, and refuses to run if access keys are set in its environment. Bedrock is called only from the server, never from the browser.
- **Images:** a frame leaves the browser only when you click Analyse. It goes to Amazon Bedrock and is processed under AWS service terms. StepClear does not save images to S3, a database or disk, and logs only metadata (status, object count, latency, AWS error name).
- **Model output:** treated as untrusted. It is checked against a strict schema, a malformed reply produces an error rather than a guess, and model text is rendered only as text.
- **Local storage:** the route and the review record (metadata only) live in the browser's `localStorage`.
- **Local-only:** the dev and start servers bind to `127.0.0.1`. The API routes have no authentication, so do not expose them publicly.

## Known limitations

- **One frame:** each analysis judges a single frame. It cannot see objects hidden from the camera, and it cannot judge surface hazards such as ice or a step.
- **Fixed camera:** the route assumes the camera view doesn't change. A size or aspect change triggers a warning, but a pan or zoom is not detected.
- **Detection accuracy:** this depends on Nova 2 Lite and has been checked on a single live frame (a cardboard box with an 80% overlap score). Accuracy across scenes, lighting and weather has not been measured.
- **Local, single user:** the review record is browser-local and user-editable, so it is a demo record, not an audit trail. Server state such as WHEP sessions and the request cooldown lives in one process.
- **Dependency advisories:** these are open in the existing dependencies, including a critical one in `next` 15.5.18. See [Known dependency advisories](#known-dependency-advisories-open).

## Attribution and licence

StepClear is built on Amazon's [Ring API Hello World](https://github.com/AmazonAppDev/ring-api-helloworld) sample, which is MIT licensed (Copyright (c) 2026 Amazon; see [LICENSE](LICENSE)). The StepClear additions include:
- frame capture and the secure WHEP session lifecycle;
- the route editor;
- Bedrock analysis and the obstruction geometry;
- the human review workflow;
- the tests.

They are distributed under the same licence. The sample's original documentation follows unchanged below, apart from the StepClear sections added within it.

---

# Developer guide (from the Ring API Hello World sample)

Get started with the [Ring Partner API](https://developer.amazon.com/docs/ring/api-documentation.html) — explore device APIs from your terminal and stream live video in your browser.

![Next.js](https://img.shields.io/badge/Next.js-14-black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-blue)
![Python](https://img.shields.io/badge/Python-3.8+-blue)

## What's Inside

| Path | What it does | You need |
|------|-------------|----------|
| `scripts/` | Python scripts to call Ring APIs from your terminal | Python 3.8+ and a token |
| `app/` | Next.js web app with live video streaming and real-time event dashboard | Node.js 18+ and a token |

---

> 🚀 **Coming from the [Ring Developer Playground](https://developer.amazon.com/ring/console/playground)?**
>
> You already have a token — jump straight to:
> - **[Explore APIs from your terminal →](#step-2-explore-apis-python-scripts)** (Python, no web app needed)
> - **[Live stream in your browser →](#step-3-live-video-stream-web-app)** (Node.js, one command)

---

## Step 1: Get Your Token

1. Go to the [Ring Developer Playground](https://developer.amazon.com/ring/console/playground)
2. Click **Generate Token**
3. Copy the access token

The Playground gives you a short-lived access token (~30 minutes) that works with all Ring APIs. No app registration, OAuth setup, or client credentials needed — just the token.

> **Note:** When the token expires, return to the Playground and generate a fresh one.

---

## Step 2: Explore APIs (Python Scripts)

Call any Ring API directly from your terminal. Each script is a self-contained code snippet you can copy into your own project.

### Setup

```bash
cd scripts
pip install -r requirements.txt
```

### Usage

Run the interactive explorer:

```bash
python explore_apis.py --token "eyJ..."
```

This shows a menu where you pick which API to call:

```
=== Ring API Explorer ===
Use your token to call any Ring API.

1. List Devices
2. Device Status
3. Device Capabilities
4. Device Location
5. Device Configurations
6. Event History
7. User Profile
8. Run All
0. Exit

Select an API to call:
```

Or run individual scripts directly:

```bash
# List all your devices
python list_devices.py --token "eyJ..."

# Check if a device is online
python device_status.py --token "eyJ..." --device-id "ava1.ring.device.XXX"

# Get device capabilities (video codecs, motion detection, etc.)
python device_capabilities.py --token "eyJ..." --device-id "ava1.ring.device.XXX"

# Get device location (country/state)
python device_location.py --token "eyJ..." --device-id "ava1.ring.device.XXX"

# Get device configurations (motion zones, privacy zones)
python device_configurations.py --token "eyJ..." --device-id "ava1.ring.device.XXX"

# Get event history (motion events, doorbell presses, live views)
python event_history.py --token "eyJ..." --device-id "ava1.ring.device.XXX"

# Get your user profile
python user_profile.py --token "eyJ..."
```

> **Tip:** If you don't pass `--device-id`, scripts that need one will auto-discover your first device.

Each script prints the equivalent `curl` command so you can copy it into Postman, your own code, or any HTTP client:

```
→ GET https://api.amazonvision.com/v1/devices
  curl -X GET "https://api.amazonvision.com/v1/devices" \
    -H "Authorization: Bearer $TOKEN"
```

### Available Scripts

| Script | API Endpoint | Description |
|--------|-------------|-------------|
| `list_devices.py` | `GET /v1/devices` | List all accessible devices |
| `device_status.py` | `GET /v1/devices/{id}/status` | Check if device is online/offline |
| `device_capabilities.py` | `GET /v1/devices/{id}/capabilities` | Video codecs, motion detection, image enhancements |
| `device_location.py` | `GET /v1/devices/{id}/location` | Country and state (for compliance) |
| `device_configurations.py` | `GET /v1/devices/{id}/configurations` | Motion zones, privacy zones, image settings |
| `event_history.py` | `GET /v1/history/devices/{id}/events` | Past motion, doorbell, and live view events |
| `user_profile.py` | `GET /v1/users/me` | Your Ring account ID, name, and email |
| `explore_apis.py` | All of the above | Interactive menu to call any API |

---

## Step 3: Live Video Stream (Web App)

Stream live video from a Ring device directly in your browser using WebRTC.

### Setup

```bash
# Install dependencies
npm install

# Create your environment file
cp .env.example .env.local
```

Edit `.env.local` and paste your token from Step 1:

```env
RING_ACCESS_TOKEN=eyJ...paste_your_token_here
```

### Run

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser. The dev and start servers bind to `127.0.0.1` only, because the API routes have no authentication and the analysis route can incur AWS charges.

The app will:
1. Auto-discover devices associated with your token
2. Show a **Start Live Stream** button
3. Click it to begin a WebRTC live video stream from your Ring device
4. While streaming, click **Capture Frame** to grab the current decoded frame as a thumbnail (kept in browser memory only). It refuses with a message until the video has a decoded frame with nonzero dimensions.

When the token expires, paste a fresh one from the Playground into `.env.local` and restart the server. Ring 401/403 responses show as "Ring access token expired or invalid". The access token never leaves the server.

| Failure | Behaviour | Recovery |
|---------|-----------|----------|
| Token expired/invalid (401/403) | Error shown under Start / device discovery | New Playground token in `.env.local`, restart |
| Ring API slow (>10 s) or redirects | Request aborted, error shown (redirects are never followed) | Retry Start |
| WebRTC connection fails | "Connection failed" shown, Start re-enabled | Start again; regenerate token if repeated |
| Stop cannot delete the WHEP session | "Session cleanup failed (HTTP n)" shown | Session ids live in server memory; a dev-server restart forgets them |
| Tab closed while streaming | Best-effort session delete (`keepalive`) | None needed |

### Mark an accessible route (StepClear)

1. Start the stream and click **Capture Frame**.
2. Click **▸ Step 3–4: Mark and analyse the accessible route**, then click 3–8 points on the captured image and **Close route** (or click the first point).
3. Drag points to adjust. Keyboard users can Tab to a point, then use the arrow keys (Shift for bigger steps), Delete to remove it and Ctrl+Z to undo.
4. **Save** stores the route in this browser's `localStorage` under `stepclear.zone.v1:<deviceId>`. **Export JSON** and **Copy JSON** give the same typed structure (`schemaVersion`, `deviceId`, `image` size, normalised `vertices`, timestamps).

Routes that cross themselves, have points outside the image or too close together, or enclose almost no area are rejected with an explanation. Points are stored as 0–1 fractions of the frame, so they stay aligned when the window resizes. A warning appears if a new frame's size or aspect ratio differs from the one the route was drawn on. It cannot detect every camera framing change.

Privacy: the route editor keeps captured frames in browser memory. It never uploads or stores them; only the route JSON is saved. Saved routes are per browser and per origin (`localhost` and `127.0.0.1` are separate).

### Analyse the route with Amazon Bedrock (StepClear)

After saving a route, click **Analyse accessible route**. Nothing is sent until you click. The click sends:

- **To Amazon Bedrock:** only the captured JPEG and fixed object-detection instructions. The model is Amazon Nova 2 Lite via the US geo inference profile `us.amazon.nova-2-lite-v1:0`, called from `us-east-1`; AWS may process the request in us-east-1, us-east-2 or us-west-2 under AWS service terms.
- **To this app's server only:** the saved route polygon, used for the overlap check. It is never sent to Bedrock.

StepClear does not save captured images to S3, a database or disk, and its logs hold only metadata (status, object count, latency, AWS error name).

The model only finds objects and their bounding boxes. This app's code then compares each box with the route:

| Result | Meaning |
|---|---|
| **Potential obstruction** | Good image, and at least one reliably located object (high/medium confidence) overlaps the route |
| **Uncertain** | Poor or unusable image (even if objects overlap), or an object that only possibly touches the route (low confidence, a thin overlap, near the edge) or could not be located reliably |
| **No visible obstruction detected** | Good image, and no detected object overlaps or is near the route |

Every result is a camera-based assessment. A person must check the route before relying on it.

**Overlap score.** The percentage shown per object is a geometric overlap score, not a probability or confidence: the area where the object's bounding box and the route polygon intersect, divided by the smaller of the two areas (computed in image pixels). A small parcel fully inside the route and a large object covering the whole route both score 100%. An object needs a score of at least 5% and high or medium model confidence to count as a reliable overlap. A box that touches the route or lies within 2% of the frame diagonal of it counts only as "possibly touches".

**Reading the overlay.** The route is drawn in cyan. Each bounding box comes from the model, and its outline shows the deterministic result: solid red for an overlap, dashed amber for a possible touch, grey for not on the route. Objects whose box failed validation (for example a near-full-frame box) are not drawn. They are listed as "location unreliable" with the reason.

**Live acceptance (G4, 2026-10-21).** One user-initiated analysis of a real Ring Developer Playground frame. Result as reported by the tester:

| Field | Value |
|---|---|
| Model / Region | `us.amazon.nova-2-lite-v1:0` / `us-east-1` |
| Latency | 3015 ms |
| Image quality | good |
| Cardboard box | high confidence, overlap score 80% (overlaps route) |
| Snow pile | high confidence, full-frame box rejected (location unreliable) |
| Overall | Potential obstruction |

The frame, route polygon, model bounding box and evidence rendered on the captured image. The frame and model reply were not stored.

#### AWS setup

1. Create a dedicated AWS identity for StepClear (an IAM Identity Center permission set or role is preferred) with only this policy (replace `<ACCOUNT>`; confirm the destination Regions with `aws bedrock get-inference-profile --inference-profile-identifier us.amazon.nova-2-lite-v1:0`):

   ```json
   { "Version": "2012-10-17", "Statement": [
     { "Effect": "Allow", "Action": "bedrock:InvokeModel",
       "Resource": "arn:aws:bedrock:us-east-1:<ACCOUNT>:inference-profile/us.amazon.nova-2-lite-v1:0" },
     { "Effect": "Allow", "Action": "bedrock:InvokeModel",
       "Resource": ["arn:aws:bedrock:us-east-1::foundation-model/amazon.nova-2-lite-v1:0",
                    "arn:aws:bedrock:us-east-2::foundation-model/amazon.nova-2-lite-v1:0",
                    "arn:aws:bedrock:us-west-2::foundation-model/amazon.nova-2-lite-v1:0"],
       "Condition": { "StringEquals": { "bedrock:InferenceProfileArn":
         "arn:aws:bedrock:us-east-1:<ACCOUNT>:inference-profile/us.amazon.nova-2-lite-v1:0" } } }
   ]}
   ```

2. Configure it as a named profile (for example `aws configure sso --profile stepclear`) and sign in with `aws sso login --profile stepclear`.
3. In `.env.local`, set `STEPCLEAR_AWS_PROFILE=stepclear` (see `.env.example`). The server uses only this profile: it ignores `AWS_PROFILE`, never falls back to another identity, and refuses to run if AWS access keys are set in its environment.
4. Restart `npm run dev`.

| Failure | Behaviour | Recovery |
|---------|-----------|----------|
| `STEPCLEAR_AWS_PROFILE` unset, or AWS keys in the server environment | "aws_config" error, no AWS call | Set the profile in `.env.local` / remove the keys, restart |
| SSO session expired or profile missing | "aws_auth": credentials missing or expired | `aws sso login --profile stepclear` |
| Identity lacks permission | "aws_access_denied" | Fix the IAM policy above |
| Bedrock slow (>30 s), throttled or unavailable | Request aborted / "throttled" / "upstream" error | Retry later |
| Model reply malformed, cut short or off-schema | "model_output_invalid"; no assessment is shown | Retry; nothing is guessed from a bad reply |
| Route drawn on a different frame size | Refused before any AWS call | Redraw and save the route on the current frame |
| Repeated clicks | One analysis at a time, 10 s cooldown | Wait |

### Review and resolve a finding (StepClear)

When an analysis returns **Potential obstruction** or **Uncertain**, a **Step 5 · Human review** card opens below the route controls.

1. **Acknowledge finding.** Status changes from Open to Acknowledged.
2. Resolve it in one of two ways. They are recorded and labelled differently:
   - **Record my resolution:** only after ticking "I personally inspected the route and removed the obstruction". The label is *person-attested, not verified by camera*.
   - **Simulate resident-confirmed removal (demo only):** for demos on simulated footage such as the Ring Developer Playground. The timeline actor is "Demo simulation", and the label says nothing was physically inspected or verified.
3. **Recheck (optional):** capture a **new** frame and click Analyse. Re-analysing the same frame is ignored. A recheck that still shows a potential obstruction reopens the review. A clear recheck is recorded as "no visible obstruction detected (camera-based assessment, not proof of removal)". StepClear never marks a removal as AI-verified.
4. **Close review** (with confirmation) deletes the review from this browser. The analysis still on screen cannot reopen it; only a newly captured frame can open a new review.

The review and its timeline are restored after a page reload without another Bedrock call. They are stored in this browser's `localStorage` under `stepclear.review.v1:<deviceId>` and contain only metadata: statuses, timestamps, model and Region, and object labels with overlap scores. They never contain images, bounding boxes or model evidence text.

Because the record is browser-local and editable by the user, it is a demo record, not an audit trail.

### Known dependency advisories (open)

`npm audit` on 2026-10-21 reports 17 advisories (1 critical, 11 high, 5 moderate). All of them are in dependencies that existed before StepClear's Bedrock work, none in the AWS SDK:

- **Critical:** `next` 15.5.18 (Server Actions denial of service).
- **High:** `postcss`, `tailwindcss` (via `chokidar` → `braces`/`micromatch`), `fast-glob`, `browserslist`, `fast-uri`, `nanoid`, `sharp`, `source-map-js`.
- **Moderate:** `ajv`, `baseline-browser-mapping`, `postcss-selector-parser`, `protobufjs`, `yaml`.

They are recorded for a dedicated upgrade. Until then the app runs only on `127.0.0.1`.

### Tests

```bash
npm test            # offline unit tests; Node built-in runner with native TS type stripping (verified on Node 24)
npm run typecheck
```

---

## Advanced: Full Dashboard (Refresh Token Mode)

For production integrations with long-lived sessions, the app supports OAuth refresh tokens with auto-renewal. This mode shows the full dashboard including webhook events, video processors, and canvas overlays.

### Setup

```env
RING_REFRESH_TOKEN=your_refresh_token_here
RING_CLIENT_ID=your_client_id_here
RING_CLIENT_SECRET=your_client_secret_here
```

All three variables are required. The app automatically refreshes the access token when it expires.

See [Authentication](https://developer.amazon.com/docs/ring/authentication.html) for how to obtain refresh tokens through the OAuth account linking flow, and [Configure Your Ring Application](https://developer.amazon.com/docs/ring/app-registration.html) for how to get your client credentials.

### Device ID (Optional)

```env
NEXT_PUBLIC_RING_DEVICE_ID=your_device_id_here
```

If set, the app uses this device directly instead of auto-discovering.

### Important

Do not set both `RING_ACCESS_TOKEN` and `RING_REFRESH_TOKEN` — the app will show a configuration error. Use one or the other.

---

## Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `RING_ACCESS_TOKEN` | Access token from the [Playground](https://developer.amazon.com/ring/console/playground) | Yes (if not using refresh token) |
| `RING_REFRESH_TOKEN` | OAuth refresh token from [account linking](https://developer.amazon.com/docs/ring/authentication.html) | Yes (if not using access token) |
| `RING_CLIENT_ID` | OAuth client ID from [app registration](https://developer.amazon.com/docs/ring/app-registration.html) | Yes (only with refresh token) |
| `RING_CLIENT_SECRET` | OAuth client secret from [app registration](https://developer.amazon.com/docs/ring/app-registration.html) | Yes (only with refresh token) |
| `NEXT_PUBLIC_RING_DEVICE_ID` | Device ID (skips auto-discovery) | No |
| `NEXT_PUBLIC_RING_DEVICE_NAME` | Display name for the device | No |
| `RING_WEBHOOK_SECRET` | Bearer token for [webhook auth](https://developer.amazon.com/docs/ring/notifications.html) | No |
| `STEPCLEAR_AWS_PROFILE` | AWS profile name used for Bedrock route analysis (never a key) | Only for route analysis |
| `BEDROCK_REGION` | Bedrock Region (default `us-east-1`) | No |
| `BEDROCK_MODEL_ID` | Model or inference profile ID (default `us.amazon.nova-2-lite-v1:0`) | No |

---

## Features

### Access Token Mode (Playground)
- **Live Video Streaming** — WebRTC-based low-latency video from Ring devices
- **Auto Device Discovery** — Automatically finds devices linked to your token
- **Simplified UI** — Full-screen live view, no distractions

### Refresh Token Mode (Production)
- Everything above, plus:
- **Webhook Events** — Real-time SSE for Ring camera webhooks (motion, doorbell, etc.)
- **Video Processors** — Plugin system for real-time video analysis
- **Hand Tracking Game** — Catch-the-box game using MediaPipe hand detection
- **Canvas Overlays** — Bounding boxes, heatmaps, and visual effects

---

## Architecture

```
scripts/
├── explore_apis.py            # Interactive API explorer
├── list_devices.py            # GET /v1/devices
├── device_status.py           # GET /v1/devices/{id}/status
├── device_capabilities.py     # GET /v1/devices/{id}/capabilities
├── device_location.py         # GET /v1/devices/{id}/location
├── device_configurations.py   # GET /v1/devices/{id}/configurations
├── event_history.py           # GET /v1/history/devices/{id}/events
├── user_profile.py            # GET /v1/users/me
└── requirements.txt           # Python dependencies

app/
├── page.tsx                   # Main dashboard
├── components/                # UI components
├── hooks/
│   ├── useWebRTCStream.ts     # WebRTC connection management
│   ├── useEventStream.ts      # SSE with auto-reconnect
│   └── useCanvasOverlay.ts    # Optimized render loop
└── api/
    ├── webhook/               # Webhook receiver + SSE endpoint
    └── ring/                  # Ring API integration
        ├── config/            # Auth mode detection
        ├── devices/           # Device discovery + status
        ├── stream/            # WebRTC WHEP live streaming
        ├── events/            # Event history
        └── token/             # Token info

lib/
├── auth.ts                    # Token management (access token / refresh token)
├── video-processors/          # Plugin system for video analysis
├── schemas/                   # Zod validation schemas
└── sse-broadcast.ts           # SSE client management
```

---

## Video Processors

Built-in processors (available in refresh token mode):

| Processor | Description |
|-----------|-------------|
| 🎯 Catch the Logo | Hand-tracking game with fire effects |
| 🌡️ Motion Heatmap | Visualizes motion as color overlay |
| 💡 Brightness Analyzer | Analyzes frame brightness levels |

### Creating Custom Processors

```typescript
import {VideoProcessor, ProcessorResult} from './types';
import {processorRegistry} from './registry';

class MyProcessor implements VideoProcessor {
  id = 'my-processor';
  name = 'My Processor';
  description = 'Does something cool';
  enabled = false;

  async process(
    frame: ImageData,
    canvas: HTMLCanvasElement,
    video: HTMLVideoElement,
  ): Promise<ProcessorResult | null> {
    return {
      id: `my-${Date.now()}`,
      processorId: this.id,
      timestamp: Date.now(),
      data: {},
      boundingBoxes: [{x: 0, y: 0, width: 100, height: 100, label: 'Detected'}],
    };
  }
}

processorRegistry.register(new MyProcessor());
```

See [docs/video-processors.md](docs/video-processors.md) for the complete guide.

---

## Webhook Integration

Available in refresh token mode. The dashboard receives webhook events via POST and broadcasts them to connected clients via SSE.

```bash
# Send a test event
curl -X POST http://localhost:3000/api/webhook \
  -H "Content-Type: application/json" \
  -d '{"event_type": "motion_detected", "device_id": "camera-1"}'
```

Configure your Ring webhook to POST to `/api/webhook`. Set `RING_WEBHOOK_SECRET` in `.env.local` for authentication.

---

## API Reference

For full API documentation:
- [Ring Partner API Documentation](https://developer.amazon.com/docs/ring/api-documentation.html)
- [Live Video Streaming (WHEP)](https://developer.amazon.com/docs/ring/live-video.html)
- [Device Discovery](https://developer.amazon.com/docs/ring/device-discovery.html)
- [Authentication Guide](https://developer.amazon.com/docs/ring/authentication.html)

---

## Tech Stack

- **Scripts**: Python 3.8+ with `requests`
- **Web App**: Next.js 14 (App Router), TypeScript, Tailwind CSS
- **Video**: WebRTC (WHEP protocol), MediaPipe Hands
- **Validation**: Zod
- **Events**: Server-Sent Events (SSE)

---

## Development

```bash
# Run web app with hot reload
npm run dev

# Type checking
npx tsc --noEmit

# Build for production
npm run build
```

---

## License

[MIT](LICENSE)
