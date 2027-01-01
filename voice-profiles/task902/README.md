# Task #902 — independent Ch-IO voice integration

This directory is a source-only handoff. Rebecca's exact original JSON already exists one directory above; it is not duplicated or altered. The exact original crew Markdown is preserved here as an unaudited draft. The original sources are hashed in the manifest. No audio, models, credentials, account data, production changes or FULL_REZZ components are added.

## Replit workflow

In Ch-IO and Ch-IO VOICE, import only this directory and the exact Rebecca JSON from the Task #902 branch; do not merge or reset an existing checkout to this branch. Configure a manual **Task 902 Source Preflight** workflow to run `python3 voice-profiles/task902/verify_sources.py` from the project root. Stop if it exits nonzero. This check validates source bytes and schema identity; it is not authentication, registration, binding, inference, or a live call.

Ch-IO is the owner-authorized host: after successful preflight, use its independent generic Voice profiles UI, select the current signed-in owner's writable, non-archival Rebecca continuation, confirm explicitly, then verify persisted read-back. Never infer account ownership from a record ID. Do not bind any seed or archive. Import the Markdown via the independent draft UI; stage Sasha, T-Bug, Arezo and Ilex only as unaudited/unbound drafts.

Ch-IO VOICE is the local speech worker: require the exact JSON digest and verify the independently installed Studio profile ID, revision and reference before reporting registration. Use the already recovered Windows Voice Profile Studio 3.0.0 runtime; never upload the model weights or expose the worker to public traffic. Report unavailable in hosted Replit when the local installation is not accessible. No cloud fallback. Validate per-utterance ASR, render job submission/polling/cancel and verified audio retrieval before testing an authenticated real call. Do not claim actual neural inference or live call success based on fixtures. Human listening review remains pending. No automatic production binding, migration, deployment or publishing.

## Local host contract

The worker's live-call job API is a server-to-server interface, not a browser API. The API process must bind to `127.0.0.1`, set `VOICE_STUDIO_LOCAL_ONLY=1`, and receive a randomly generated `CHIO_VOICE_HOST_TOKEN` of at least 32 characters through the local secrets/configuration mechanism. Keep that token on the Ch-IO and Ch-IO VOICE servers; never put it in Vite variables, HTML, local storage, or browser requests. Forwarded-IP headers do not grant loopback access.

On the Windows machine that runs the independent Studio, configure absolute local paths for `VOICE_STUDIO_ROOT` (the approved worker bridge), `VOICE_STUDIO_APP_ROOT` (the Studio Python package root), `VOICE_STUDIO_PYTHON` (the installed interpreter), `VOICE_STUDIO_WORKSPACE` (the writable local profile/render workspace), and `VOICE_STUDIO_MODEL_ROOT` (the recovered model directory containing its manifest). The worker checks these paths, the offline runtime health, profile revision, and reference before reporting readiness; a path existing alone is not proof of model inference. Restart the local API process after configuring them. Never point these variables at protected FULL_REZZ material.

Before calling the renderer, Ch-IO must authenticate the signed-in account, read back that account's writable non-archival Rebecca continuation, and confirm its approved voice binding. Only Ch-IO's server may then call `POST /api/voice-call/jobs` with the bearer token and:

```json
{
  "profileSelection": {
    "profileId": "voice_57373fea79f3473e",
    "revision": 2,
    "sourceSha256": "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29",
    "approved": true
  },
  "text": "The completed ENGRAM reply"
}
```

This is an assertion by the authenticated Ch-IO service, not a user-provided claim. The worker rejects missing or invalid host credentials, unsupported profile IDs/revisions/hashes, missing source registration, or a failed local Studio profile check. The worker does not receive an owner ID, create a binding, or modify ENGRAM history. Draft profiles are not eligible.

Successful job submission returns `202` with `jobId`. Poll `GET /api/voice-call/jobs/{jobId}` with the same bearer token until `completed`, `failed`, or `canceled`, using a bounded timeout and backoff. `POST /api/voice-call/jobs/{jobId}/cancel` aborts a pending or active worker process; native inference may not stop until process termination. On `completed`, fetch the returned `audioUrl` with the same server-side authorization, verify the response hash against `audioSha256`, then hand the verified WAV to the authenticated Ch-IO client for playback. Completed WAVs remain marked pending human listening review, not approved output. Jobs are in memory and are lost if the API process restarts.

The current ENGRAM voice-chat page has no authenticated Ch-IO session or server-side binding resolver, so it must not submit profile claims or render jobs itself. Ch-IO still needs to call this contract from its authenticated server and provide a session-authorized playback path to its UI. Until that host bridge and the local Studio registration are available, spoken replies remain disabled.

FULL_REZZ is immutable, including integration code, seeds, archives, and embedded copies. Keep all changes limited to independent generic source paths. If an operation cannot be done without touching protected paths, stop and report it.
