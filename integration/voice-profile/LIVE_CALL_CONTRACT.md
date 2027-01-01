# Local live-call speech contract

This companion contract extends the existing ENGRAM/Ch-IO voice-profile worker. It does not replace the conversation API, profile binding, narration, or standalone profile-generation flows.

## Version and privacy

- Contract version: `1.0.0`
- All audio recognition and profile-based synthesis run through ENGRAM's built-in local voice runtime inside the loopback desktop app (bundled `voice_studio`: faster-whisper ASR, F5-TTS reference conditioning and bundled generic speech). No separately installed voice program is required.
- Audio remains on the device. The worker has no cloud fallback and does not upload microphone or reference audio.
- A caller may send the resulting transcript to the existing conversation provider. That provider's configured privacy and network behavior remains controlled by Ch-IO.
- Ch-IO remains the account and authorization authority. It must resolve a user's approved voice binding before sending the resulting local Studio profile ID to this worker. This companion has no account authentication and creates no ENGRAMs or bindings.
- Never send a client-supplied model, workspace path, or unauthenticated account identifier.

## Safe local deployment

The worker routes fail closed unless the API process is explicitly configured for the Windows desktop:

- Bind the API listener with `HOST=127.0.0.1`.
- Set `VOICE_STUDIO_LOCAL_ONLY=1` only in the local desktop launch environment.
- The desktop app sets `ENGRAM_VOICE_BRIDGE`, `ENGRAM_VOICE_RUNTIME_ROOT`, `ENGRAM_VOICE_PYTHON`, `ENGRAM_VOICE_WORKSPACE` and `ENGRAM_VOICE_MODEL_ROOT` to its own packaged resources. A manual API launch may point these at app-owned directories; never point them at protected `components/full_rezz` material.
- Keep the service on the loopback interface. Do not set the local-only flag for a hosted Replit preview, reverse proxy, or published deployment.
- The worker ignores `X-Forwarded-For` and other proxy headers. It checks the socket peer address and the local-only launch configuration; do not use proxy headers as authentication.
- When present, the `Host` header and browser `Origin` must also name a loopback host. Do not route public traffic through a reverse proxy to this service.

`ENGRAM_VOICE_BRIDGE` points at ENGRAM's own bridge folder containing `local_worker.py`; `ENGRAM_VOICE_RUNTIME_ROOT` is the app's staged runtime folder containing `voice_studio/` and bundled resources; `ENGRAM_VOICE_PYTHON` is the bundled interpreter; `ENGRAM_VOICE_WORKSPACE` is the app's writable local voice workspace; `ENGRAM_VOICE_MODEL_ROOT` is the bundled model directory with its manifest (default: `<runtime root>/models`). The bridge runs with the bundled runtime, sets `PYTHONDONTWRITEBYTECODE=1`, and enforces offline mode. No model is downloaded or replaced automatically. The health and capability checks report unavailable when required paths, packages, model assets, or their integrity checks are missing.

## Source library import and lookup

These routes are loopback-only and operate on the configured local workspace. They do not write to Ch-IO's database:

- `GET /api/voice-profile-worker/profile-library` returns `{ localOnly, available, rebecca, crewDrafts }`. A Rebecca entry is reported only while its source SHA-256 and metadata match and a fresh built-in voice runtime profile check confirms `voice_57373fea79f3473e`, revision `2`.
- `POST /api/voice-profile-worker/profile-library/rebecca/import` accepts the exact original JSON bytes as `application/octet-stream`, maximum 512 KiB. It requires SHA-256 `8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29`, schema `1.0.0`, the stable profile ID, and revision 2. A hash mismatch returns `422` and is not saved. `201` means exact bytes were staged and the built-in voice runtime registered the matching profile ID and revision in the app's local voice workspace; `202` means exact bytes were staged but the runtime is unavailable, so registration remains pending. The response states `bindingCreated: false`. Audit metadata is preserved separately from likeness approval; listening review remains pending and Windows execution is not certified by import.
- `POST /api/voice-profile-worker/profile-library/crew-drafts` accepts the original crew Markdown bytes as `application/octet-stream`, maximum 512 KiB. It requires the literal names Sasha Yakovleva, T-Bug, Arezo, and Ilex. The source Markdown is kept intact; the separate collection marks each as revision 1, `draft_only`, unaudited, with null profile ID, reference audio, and acoustic measurements. It does not bind or render drafts.

The Replit-hosted API cannot access the user's Windows Studio directory. In that environment these routes report unavailable; selecting a local path in the browser does not grant the hosted process access to it.

## Capability discovery

`GET /api/voice-call/capabilities` returns protocol version, local-only/fallback flags, ASR and F5 availability, supported transcription languages, input format/limits, streaming status, and cancellation behavior. This route is loopback-only. Hosted preview and published services report unavailable rather than reaching a workstation.

The current capability response explicitly reports no continuous input streaming, no partial transcript hypotheses, and no persistent ASR session. Ch-IO must segment and bound utterances itself. ASR and synthesis availability means the configured offline health checks passed; it does not establish latency, accuracy, voice identity, or listening approval.

## Utterance transcription

`POST /api/voice-profile-worker/transcribe`

- Authorization: loopback-only desktop process; no public bearer-token or remote-client mode is added.
- Request: raw WAV body, `Content-Type: audio/wav`, and optional `X-Transcription-Language` using the language-settings enum (`auto`, `en`, `es`, `fr`, `de`, `pt`, `it`, `ru`, `ja`, `ko`, `zh-Hans`, `ar`, `hi`).
- Audio: mono, signed 16-bit PCM, 16 kHz; at most 30 seconds and 1,000,000 bytes per utterance.
- Concurrency: one recognition request at a time per local API process; concurrent requests receive `429` with `Retry-After: 1`, rather than growing an unbounded audio queue.
- Response: local transcript, detected language, elapsed processing time, and timestamped recognized chunks. These chunks are model segments, not guaranteed live partial hypotheses.
- Errors: `400` for malformed format/language; `403` outside loopback; `503` when local runtime/model is missing or recognition fails. No alternative service is contacted.
- Cancellation: aborting the HTTP request terminates the local worker.

The current adapter processes one completed utterance per request, with a fresh local worker process per utterance. Input audio streaming, persistent ASR sessions, browser VAD, and partial hypotheses are not implemented by this contract yet; callers must define and upload bounded utterances. Per-utterance worker startup can add latency, so low-latency continuous conversation is not yet verified.

## Profile-based synthesis and conversation

For the independent Ch-IO host interface, use the loopback worker routes below instead of creating a binding in the companion app:

1. Ch-IO authenticates the account and resolves its own authorized binding.
2. Ch-IO checks `GET /api/voice-call/capabilities`, then posts `{ "profileId": "voice_57373fea79f3473e", "text": "...", "style": "neutral", "rate": 1, "seed": 20261012, "steps": 32 }` to `POST /api/voice-call/jobs`. The host-provided profile ID must have a verified local Studio registration. The worker does not accept workspace/model paths.
3. The endpoint returns `202 { "jobId": "call_<uuid>", "status": "pending", "createdAt": "..." }`. Poll `GET /api/voice-call/jobs/:jobId`; job states are `pending`, `processing`, `completed`, `failed`, or `canceled`.
4. A completed poll includes generation ID, exact audio SHA-256, byte length, duration, local audio URL, `humanListeningReview: "pending"`, and `automaticallyApproved: false`. Retrieve the WAV from that URL; the server rechecks its generation audit and checksum before returning it.
5. `POST /api/voice-call/jobs/:jobId/cancel` aborts pending or processing host jobs by terminating their isolated Python worker. Native inference may take until OS process termination. Completed/failed jobs return `409`; missing/expired jobs return `404`.

Host render errors include `400` for invalid request data, `403` outside loopback, `409` for an absent/unverified profile registration, `429` when another local render is active or the bounded 8-job map is full, and `503` when the local runtime is unavailable. The subprocess has a four-minute timeout. At most one host render and one transcription run at a time; terminal job records are pruned after one hour. These host jobs are held in memory and are lost if the API process restarts. No app-level durable queue or replay is promised by this host route.

The older ENGRAM-bound routes remain available for the standalone app's existing local flows. They are not the Ch-IO account-binding API and must not be used to create duplicate production bindings.

The existing standalone ENGRAM flow uses:

1. `POST /api/openai/conversations/:id/messages` for the configured Ch-IO conversation stream.
2. `POST /api/voice-profile-worker/render` with the ENGRAM ID and assistant text. The server resolves the saved profile binding and language/style settings.
3. Poll `/api/voice-profile-worker/jobs/:jobId`; play the returned local audio URL only after checksum verification.
4. Cancel a render with `POST /api/voice-profile-worker/jobs/:jobId/cancel` while it is still pending. Processing renders currently cannot be interrupted.

Synthesis remains asynchronous local WAV output and requires human listening review. The built-in runtime uses the reference-conditioned F5 voice when the local voice workspace has a verified reference clip for the profile; otherwise it uses the bundled generic multilingual speech engine and records that engine in the renderer audit. The current renderer does not stream audio chunks, so the caller plays the completed WAV. This preserves the existing narration/profile pipeline and does not substitute browser speech synthesis.

## Compatibility and status

The existing render-task schema remains `1.0.0`; `GET /api/voice-call/capabilities` is additive. Ch-IO should check capabilities before opening a call, keep text input available when unavailable, and treat unsupported languages/models as errors rather than silently changing voices. A `true` ASR capability means the local package and model file are present; it does not certify recognition accuracy or response latency.
