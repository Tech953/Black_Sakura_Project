# Task #902 — independent Ch-IO voice integration

This directory is a source-only handoff. Rebecca's exact original JSON already exists one directory above; it is not duplicated or altered. The exact original crew Markdown is preserved here as an unaudited draft. The original sources are hashed in the manifest. No audio, models, credentials, account data, production changes or FULL_REZZ components are added.

## Replit workflow

In Ch-IO and Ch-IO VOICE, import only this directory and the exact Rebecca JSON from the Task #902 branch; do not merge or reset an existing checkout to this branch. Configure a manual **Task 902 Source Preflight** workflow to run `python3 voice-profiles/task902/verify_sources.py` from the project root. Stop if it exits nonzero. This check validates source bytes and schema identity; it is not authentication, registration, binding, inference, or a live call.

Ch-IO is the owner-authorized host: after successful preflight, use its independent generic Voice profiles UI, select the current signed-in owner's writable, non-archival Rebecca continuation, confirm explicitly, then verify persisted read-back. Never infer account ownership from a record ID. Do not bind any seed or archive. Import the Markdown via the independent draft UI; stage Sasha, T-Bug, Arezo and Ilex only as unaudited/unbound drafts.

Ch-IO VOICE is the local speech worker: require the exact JSON digest and verify the independently installed Studio profile ID, revision and reference before reporting registration. Use the already recovered Windows Voice Profile Studio 3.0.0 runtime; never upload the model weights or expose the worker to public traffic. Report unavailable in hosted Replit when the local installation is not accessible. No cloud fallback. Validate per-utterance ASR, render job submission/polling/cancel and verified audio retrieval before testing an authenticated real call. Do not claim actual neural inference or live call success based on fixtures. Human listening review remains pending. No automatic production binding, migration, deployment or publishing.

FULL_REZZ is immutable, including integration code, seeds, archives, and embedded copies. Keep all changes limited to independent generic source paths. If an operation cannot be done without touching protected paths, stop and report it.
