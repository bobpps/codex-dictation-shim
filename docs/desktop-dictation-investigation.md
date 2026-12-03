# Desktop dictation investigation

Date: 2026-09-05. Installed Windows package: `OpenAI.Codex_26.901.5280.0_x64`.

## Evidence and limits

The user reports working dictation in the desktop app. The shim receives HTTP 403 with
`cf-mitigated: challenge` on two networks. These observations do not establish which desktop
transport succeeded, nor whether the transcription service accepts the CLI token.

The packaged application code was inspected read-only, directly from `app/resources/app.asar`.
No session databases, cookies, personal recordings, or desktop logs were read. No application
files were changed. Symbols below identify this build only.

## File upload path

`webview/assets/app-initial-ffce11d82782.js`, function `XRs`, sends a multipart POST to
`/transcribe`, with `file` and optional `language` fields, and reads `.text` from the JSON response.
The MIME type comes from the blob, with `audio/webm` as the fallback. This does not establish
the format used by a particular recording or that WAV is rejected.

The `EO` helper sets `originator: Codex Desktop` and requests host-side authentication and
integrity-state attachment. `X-OpenAI-Attach-Auth` and `X-OpenAI-Attach-Integrity-State` are
internal instructions consumed by the host, not headers to copy into the shim's HTTP request.

In `.vite/build/main-B6oTeDcE.js`, `performDesktopFetch` obtains authentication from the app-server
connection and uses Electron `net.fetch`, or `net.request` for upload progress. When requested,
it attaches available `X-OAI-IS` state and processes `X-OAI-IS-Update` responses. Desktop-surface
and device-check logic also exists in this shared fetch helper, but its existence does not prove
that those branches execute for this transcription request.

The shim instead uses Node's global fetch, a token read from auth.json, a configured User-Agent,
`originator: codex_desktop`, and no integrity-state exchange. These are observed implementation
differences, not individually established causes of the Cloudflare challenge.

## Streaming path

The same webview bundle has a separately enabled streaming dictation implementation.
`handleDictationStreamConnectInfoRequest` in the main bundle prepares a WebSocket connection to
`/backend-api/dictation/stream` on the production ChatGPT host. Authentication uses an app-server
token in a WebSocket subprotocol. The initial `session.start` describes mono PCM16 audio,
the selected sample rate, and server-side voice activity detection.

Both paths exist; static inspection does not reveal the active runtime feature flag.
Response shape and audio limits remain unverified against the real service.

A one-off connection-only probe using Node 25's WebSocket and the shim's configured auth.json
failed before opening. No audio or session.start message was sent. No exception details or
authentication subprotocol values were printed. This probe does not establish the HTTP status
or cause of the WebSocket failure, and does not justify adding streaming support to production.

## Next decision

### Controlled Node transport comparison

`node scripts/probe-transports.mjs` sends four requests with the same generated one-second
PCM16 silence WAV and multipart bytes. It reads CLI auth.json on each request, does not use
desktop cookies, and does not print or store response bodies. The desktop header profile
changes only originator and User-Agent; it is not a complete desktop-header replay.

Observed on 2026-09-05:

| Node transport | Header profile | Result | Cloudflare challenge |
| --- | --- | --- | --- |
| HTTPS HTTP/1.1 | Existing shim values | 403 text/html | Yes |
| HTTPS HTTP/1.1 | Observed desktop originator/User-Agent | 403 text/html | Yes |
| node:http2, negotiated h2 | Existing shim values | 200 application/json | No |
| node:http2, negotiated h2 | Observed desktop originator/User-Agent | 200 application/json | No |

Both HTTP/2 response bodies were 117 bytes; their contents were not inspected. The controlled
comparison supports implementing HTTP/2 as the next shim change. It does not prove permanent
Cloudflare acceptance, that HTTP/2 alone is its internal decision criterion, successful speech
recognition, response JSON shape, or audio-length limits. Node HTTP/2 also changes TLS negotiation
and wire behavior. The HTTP/1.1 probe uses node:https for an explicit protocol comparison, rather
than reproducing every automatic header of the shim's global fetch.

The production transport now uses `src/http2.mjs` for HTTPS, shared with the normal probe.
Eight local HTTP/2 tests cover multipart delivery, error redaction, header/body deadlines,
stream errors, credential validation, unexpected encoding, TLS trust, and h2 negotiation.
The full suite on Windows/Node 25 reports 154 passes and the six pre-existing path-separator
failures in handy-paths tests. A one-off call through the production transcribe function on
the previously authorized recording returned HTTP 200 and 39 text characters; its text was
not logged. This is a single smoke check, not verification of endpoint limits, general response
shape stability, token refresh, or the complete Handy integration. A fresh Handy dictation
after restarting the shim remains the manual acceptance step.

### Network-capture result

On 2026-09-05, a desktop Chromium network capture recorded a POST to
`https://chatgpt.com/backend-api/transcribe` with HTTP 200 and an `application/json` response.
This confirms the HTTP upload path was used in that capture. It does not verify the response
JSON shape, transcript contents, or the audio-length limit.

The request used HTTP/2, `originator: Codex Desktop`, and a CodexBrowser/Chrome 152 User-Agent.
Authorization, account-id, and Cookie headers were present; their values were not printed.
No `X-OAI-IS` header appeared in the captured outgoing header list. Thus the static presence
of integrity-state support must not be presented as the demonstrated cause of the shim failure.
Chromium transport, session cookies, header values, and possibly credentials still differ from
the shim; the capture does not isolate which difference is decisive.

The capture ended after a complete event with its outer array/object unclosed. The reader now
supports that specific case, explicitly reports `incomplete: true`, and refuses an event cut
midway through its JSON. The recovered HTTP 200 is present evidence; absent later events cannot
be inferred. The raw capture remains ignored under `logs/`.

### Debug-log observation

The launcher successfully enabled debug logging in the desktop session started at
2026-09-05T16:53:34Z. After the user reported completing a test dictation, the inspected logs
showed successful settings and usage GET requests, but no identifiable transcription upload
or dictation WebSocket event. The fetch helper redacts long path segments to `:param`; the
observed fetch timing targets were checked rather than relying only on a `/transcribe` search.
Those unrelated HTTP 200 responses are not evidence of a successful transcription request.
Streaming remains a possible explanation for the missing fetch event, not a confirmed result.
Debug logs alone did not establish the successful dictation transport or status.

The useful next evidence is the successful desktop request's transport and status, collected
as metadata only. Do not export a full network archive: it can contain authentication and speech.
That comparison must precede claims that changing a header or URL fixes the shim.

Using Electron as a separate transport would add a runtime dependency and still would not prove
that a fresh session passes the challenge. It conflicts with this repository's dependency-free
design and is not implemented here. Copying desktop cookies or integrity state is not a stable
integration contract.

A documented transcription API is a separate architectural option requiring its own credentials
and billing. It would preserve the Handy integration and recording guards, but would change the
original goal of using Codex authentication. No such provider switch was made in this investigation.
