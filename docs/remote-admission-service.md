# Standalone remote admission service

The remote-sharing foundation can now run independently of Vite using the Node service in `server/remote/`. This implements the small reachable Node-service option from the sharing plan. The Vite development adapter uses the same room store, request handler, and TURN issuer. Trystero, the original-byte range protocol, and guest Service Worker playback are unchanged.

This is a deployable foundation artifact, not a production release. Nothing has been merged, deployed, provisioned, or enabled on the existing static site. No Docker setup, TURN provider changes, firewall changes, or new relay resources are needed for the local checks.

## Build and runtime

```powershell
npm run admission:build
npm run admission:start
```

The build produces `dist-admission/main.mjs`. It uses Node built-ins at runtime and can be copied to a Node host independently of the frontend build. Vite is used at build time, not to serve the deployed API. The build targets Node 22; verification here used Node 24.22.1. Generated service output is Git-ignored and is separate from `dist/`.

Startup deliberately fails unless all three settings are supplied:

| Runtime variable | Meaning |
| --- | --- |
| `CINECOVE_REMOTE_SHARING_ENABLED=true` | Explicitly enable the standalone service; absent/false refuses startup. |
| `CINECOVE_ADMISSION_ORIGINS` | JSON array of exact frontend origins, for example `["https://cinecove.example"]`. No wildcard, trailing slash, path, credentials, or query. HTTP is permitted only for loopback development origins. |
| `CINECOVE_ADMISSION_HOST_PASSWORD` | Private 16–256 character password required for every room creation, including direct-only rooms. Enter it in the harness host-password field. Guests do not need it. |
| `CINECOVE_ADMISSION_HOST` | Bind address; defaults to `127.0.0.1`. |
| `CINECOVE_ADMISSION_PORT` | Listening port; defaults to `8787`. |

The service reads its process environment and does **not** automatically load Vite's `.env.local`. A private, Git-ignored `.env.admission.local` may hold the new server settings. For local use, Node can explicitly load the existing local TURN configuration and the new admission configuration without copying credentials:

```powershell
node --env-file=.env.local --env-file=.env.admission.local dist-admission/main.mjs
```

Do not put server passwords, Cloudflare tokens, or coturn shared secrets in `VITE_` variables. `CINECOVE_ADMISSION_HOST_PASSWORD` is the standalone room-creation gate; the Vite adapter retains its existing `CINECOVE_TURN_HOST_PASSWORD` gate when TURN is configured. Both adapters use the same server-only TURN provider settings and four-hour temporary credential behavior described in [TURN setup](turn-setup.md). No TURN provider is silently selected or replaced.

For external operation, place this single process behind an HTTPS reverse proxy or HTTPS tunnel, forwarding the API path unchanged. Configure the exact HTTPS frontend origin, not the admission-service origin, in the allowlist. Bind addresses, DNS, TLS, service supervision, hosting credentials, and routing are deployment-specific and have not been changed by this increment. A static Vercel frontend can remain as-is until intentionally configured for the service.

## Frontend connection

With the harness still explicitly enabled, configure its public API base URL before starting/building the frontend:

```dotenv
VITE_REMOTE_STREAMING_SPIKE=true
VITE_REMOTE_ADMISSION_URL=https://admission.example/remote-spike/pair
```

The URL is public configuration, not a secret. It must use HTTPS, except for HTTP loopback during local tests, and cannot include credentials, query parameters, or a fragment. The value includes the `/remote-spike/pair` base path; the client appends action names.

When this variable is absent, pairing continues to use the same-origin Vite development API. When set, requests go only to the configured service and the local Vite API is not mounted. There is no silent fallback between admission services. The client omits cookies and refuses redirects while sending participant bearer credentials. The media/worker URL stays on the **frontend** origin; source bytes still travel between approved peers.

Restart Vite after environment/backend changes and refresh both devices when ready to start a fresh pairing. No existing local environment file was edited by this work. The normal production frontend remains disabled unless `VITE_REMOTE_STREAMING_SPIKE=true` is intentionally set; explicitly use `false` when checking a disabled build because the existing local environment enables the harness.

## API and limits

`GET /healthz` returns a small readiness/version response, without credentials or room data. API requests use `/remote-spike/pair/*`, retaining the existing JSON shapes, approval, renewal, reconnect, role checks, invitation expiry, viewing deadlines, and revocation behavior.

The standalone wrapper checks browser origins before admission, supports restricted GET/POST preflights, and exposes `X-CineCove-Pairing: 1` plus `X-CineCove-Admission: node-v1` to allowed cross-origin clients. This preserves authoritative revocation classification across origins. Every room creation requires the standalone host password even with no TURN provider configured. Origin validation is a browser boundary, not a substitute for host-password or participant authentication.

The shared in-memory limits remain 32 rooms; 120 create/join/renew attempts per minute globally; 72 KiB HTTP request bodies; 64 KiB signaling messages; 128 unread signals and 512 KiB per role; and bounded TURN issuance. The Node wrapper additionally bounds headers, request/header timeouts, keep-alive, and concurrent sockets. Neither admission implementation is a media-upload endpoint. Errors and startup messages do not echo request bodies or environment values.

## Operational boundary and remaining work

Run **one process/replica**. Its memory owns the rooms, invitation mappings, tokens, TURN cache, and signaling cursors. Restart, crash, redeploy, or process replacement invalidates all rooms; guests must obtain a fresh pairing. Do not deploy this process as independent stateless function instances or multiple replicas behind a load balancer. Durable room ownership/storage and multi-instance coordination remain future work if that deployment model is selected. No automatic room resurrection is implemented.

The shared password is an initial private-test gate, not user accounts or organization membership. Internet deployment still needs the production admission review, operational abuse protection, appropriate request logging/redaction, monitoring, TLS/supervision, and real cross-network testing. TURN renewal, sessions longer than four hours, Firefox/mobile coverage, host sleep/file-loss behavior, production library/player integration, and host-authoritative watch synchronization remain open gates. This increment does not explain the earlier physical disconnect near invitation expiry.

## Verification

Use separate synthetic-test ports and explicitly blank all TURN settings in the test service/frontend processes. Do not point automated tests at the user's live server or real credentials. Standalone tests use the known synthetic password passed through `CINECOVE_TEST_HOST_PASSWORD`.

The standalone HTTP test is opt-in:

```powershell
$env:CINECOVE_ADMISSION_TEST_URL = 'http://127.0.0.1:5199'
$env:CINECOVE_TEST_HOST_PASSWORD = 'local-regression-host-password'
npx playwright test tests/remote-admission.spec.ts
```

For real cross-origin playback, configure an isolated frontend on `http://127.0.0.1:5198` with `VITE_REMOTE_ADMISSION_URL=http://127.0.0.1:5199/remote-spike/pair`, allow that exact origin on the service, and set `CINECOVE_TEST_URL` to the frontend, `CINECOVE_REMOTE_SPIKE_TEST=1`, and `CINECOVE_TEST_TRANSPORT=trystero`. The renewal browser test uses the standalone URL for its direct admission assertions when `CINECOVE_ADMISSION_TEST_URL` is present. Avoid running the same-origin-only request-injection checks against the external service without adapting their CORS fixtures.

Verification evidence is recorded in [the spike log](remote-streaming-spike.md). These tests use local synthetic fixtures and do not establish physical TURN connectivity or public deployment readiness.

References: [Node HTTP server controls](https://nodejs.org/api/http.html), [Node environment-file loading](https://nodejs.org/api/cli.html#--env-filefile), [Vite server build](https://vite.dev/guide/ssr.html#building-for-production).
