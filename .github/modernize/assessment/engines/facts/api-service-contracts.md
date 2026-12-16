# API & Service Communication Contracts

FrameDrop exposes five media API operations and three static-page/resource routes on one local HTTP server. Requests use JSON, downloads use job-status polling, and previews/files return binary streams.

## Service Catalog

| Service | Port | Category | Purpose |
|---|---|---|---|
| FrameDrop (`video-downloader` 1.0.0) | 3000 by default; `PORT` override | API Layer / Business | Serves the browser UI, validates media links, manages in-memory jobs, and launches downloader/preview tools. |
| Temporary preview range bridge | OS-assigned ephemeral loopback port | Internal Infrastructure | Makes one approved CDN file seekable to local FFmpeg; exists only while a video preview is rendered. Not an independently deployed service. |
| YouTube / Instagram and their CDNs | External HTTPS | External providers | Supply public metadata and media, subject to provider access restrictions. |

Python downloaders, curl, and FFmpeg are subprocesses, not separately deployed HTTP services. No Docker Compose, Kubernetes, API gateway, or service discovery configuration was found among the application files inspected.

## API Endpoints Inventory

All media POST requests require exactly `Content-Type: application/json` and a JSON object containing `url`. There is no API version prefix.

| Service | Method | Path | Request Type | Response Type |
|---|---|---|---|---|
| FrameDrop | GET | `/` | None | 200 HTML with content security policy |
| FrameDrop | GET | `/style.css` | None | 200 CSS |
| FrameDrop | GET | `/app.js` | None | 200 JavaScript |
| FrameDrop | POST | `/api/download` | JSON media-link object | 202 JSON job ID; 409 busy; 503 missing/unavailable tools; 500 preparation failure |
| FrameDrop | GET | `/api/download/{id}` | Job ID path parameter | 200 JSON with `downloading`, `ready`, or `error`; 404 missing/expired |
| FrameDrop | GET | `/api/download/{id}/file` | Job ID path parameter | 200 binary attachment; 409 not ready; 404 missing/expired; 500 file read failure |
| FrameDrop | POST | `/api/preview` | JSON media-link object | 200 MP4 or JPEG with `X-Preview-Carousel`; 429 preview capacity reached; 502 processing failure |
| FrameDrop | POST | `/api/preview/cover` | JSON media-link object | 200 JPEG/PNG/WebP; 204 no cover; 429 cover capacity reached; 502 processing failure |
| Internal range bridge | GET | `/{randomUUID}` | Optional byte `Range` header | 200/206 bytes; 416 invalid range; 404 wrong path/method |

Shared failures: 403 invalid Host or present Origin; 415 wrong POST content type; 413 POST body over 8192 bytes; 400 malformed JSON or unsupported media URL; 404 unrecognized routes. The main server uses JSON `{ "error": "..." }` for errors it can still return before streaming starts. A failure after preview headers are sent destroys the stream instead.

## Management & Observability Endpoints

| Service | Endpoint | Custom Metrics (if any) |
|---|---|---|
| FrameDrop | None | No health, metrics, admin, Swagger, or tracing endpoints in the implementation. Console output and per-job status polling are available. |

## DTOs & Contracts

There are no named DTO classes, gateway aggregation DTOs, ORM entities, OpenAPI/Swagger specifications, protobuf contracts, or GraphQL schemas in the inspected application. Request/response contracts are plain JavaScript objects serialized with `JSON.stringify` / `JSON.parse`; they are not declared immutable.

Contract roles are: media-link request, download-acceptance response, job-status response, and error response. Preview and file responses are binary, not JSON. The PDF technical specification contains worked JSON examples and the separate local-state/storage model.

`quality` and individual-carousel selection are not part of the backend contract. The frontend intentionally sends only `url`; unavailable settings are disabled.

## Communication Patterns

- Browser to server: same-origin HTTP. A POST starts a download and returns 202 before completion. The browser requests job status repeatedly, waiting 1000 ms between incomplete responses. This is asynchronous job execution with polling, not WebSockets or a message queue.
- Server to helpers: `spawn` / `execFile`, argument arrays, stdout/stderr. YouTube progress lines begin with `FD_PROGRESS `; the final downloader output line is a JSON-encoded absolute filename.
- Provider access: yt-dlp extracts metadata/media; curl supplies preview cover bytes and validated byte ranges; FFmpeg combines download streams without re-encoding and separately encodes preview media.
- Tool checks: 10-second subprocess timeout. Download subprocess: one-hour watchdog. Preview extraction: 45 seconds. Preview render command: 90 seconds; video-input bridge: 120-second abort window. These are stage-specific limits, not a single end-to-end SLA.
- Cover requests: curl limit of 5 seconds, subprocess timeout of 6 seconds, up to 3 redirects. Range curl requests: 25-second transfer maximum, 30-second subprocess timeout, up to 3 redirects.
- YouTube Python transfers: 30-second socket timeout, retry settings of 1, up to 4 concurrent fragments in the normal path; a timed-out supported on-demand transfer refreshes metadata once. Interrupted direct tracks retry sequentially using 1 MiB chunks; matching representations with equal known file lengths can resume partial bytes. Non-timeout errors do not trigger this metadata-refresh recovery.
- Instagram extraction/download: 30-second socket timeout, extractor retries 0, retries 1. Preview metadata: 12-second socket timeout, extractor retries 0, retries 0. Share-link resolution uses a 15-second HTTPS connection timeout.
- Capacity: one active full download per server instance, two uncached previews, four covers. There is no download queue, circuit breaker, distributed lock, discovery, gateway, broker, or load balancer.
- Preview reuse: the most recently completed preview may be reused. There is no browser HTTP cache for media API responses; implementation/storage details are in the PDF.
- Startup availability: the local server can serve its page before downloader tools are checked. Tool checks happen when media processing requires them.
- Security posture: main listener binds only to `127.0.0.1`. Host must match `127.0.0.1:<actual port>`; a supplied Origin must match its HTTP origin. Media entry URLs must use HTTPS and supported host/path shapes. There are no user accounts, authentication, role authorization, or local TLS. This is a local-use server, not a public multi-user service. The HTML has a restrictive self-origin CSP. The preview pipeline restricts extracted source hosts/protocols and limits forwarded headers. This describes existing boundaries, not a security audit or production-security certification.

## Service Technology Matrix

| Service | Web | Data Access | Cache | Diagnostics |
|---|---|---|---|---|
| FrameDrop | Node.js built-in `http`; no web framework | In-memory Maps and temporary filesystem files | Last completed preview in process memory | Console output; job-status API |
| Internal range bridge | Node.js built-in `http` | curl byte ranges | Per-preview block Map | Errors propagated to preview |
| Browser frontend | Native HTML/CSS/JavaScript | localStorage; IndexedDB folder handle | Browser blob URLs for current media | Visible status and preference warnings; console |

## Service Communication Sequence

<!-- mermaid-checked: every participant uses `participant Id as "Label"`, no \n in aliases/messages/notes, every alt/opt/loop closed by end, no `:` inside any alias -->
```mermaid
sequenceDiagram
    participant User as "User"
    participant Browser as "Browser UI"
    participant Server as "Local FrameDrop server"
    participant Worker as "Downloader subprocess"
    participant Provider as "YouTube or Instagram"
    User->>Browser: Paste supported public media link
    Browser->>Server: POST preview and cover requests
    Server-->>Browser: Preview bytes or independent preview error
    User->>Browser: Select Download
    Browser->>Server: POST /api/download with URL
    alt Server is busy or tools unavailable
        Server-->>Browser: 409 or 503 error JSON
    else Job accepted
        Server-->>Browser: 202 with job ID
        Server-)Worker: Start media processing
        Worker->>Provider: Request public metadata and media
        Provider-->>Worker: Media streams or provider error
        Worker-->>Server: Progress then filename or failure
        loop Until ready or error
            Browser->>Server: GET job status
            Server-->>Browser: Status JSON
        end
        opt Job is ready
            Browser->>Server: GET job file when delivery requires it
            Server-->>Browser: Binary attachment
            Browser-->>User: Browser handoff or confirmed folder save
        end
    end
```

Evidence: `server.js`, `app.js`, `media-preview.js`, `preview-input.js`, `youtube_download.py`, and `instagram_download.py`, inspected 11 December 2026.
