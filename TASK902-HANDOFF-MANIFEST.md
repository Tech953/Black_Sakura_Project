# Task 902 sanitized source handoff

This branch is a clean, source-only snapshot for ChatGPT/GitHub follow-on work. It has no parent history; apply it as a reviewed overlay to the existing integration baseline rather than treating it as a full repository checkout.

- Repository: `Tech953/Black_Sakura_Project` (public).
- Handoff branch: `handoff/task902-voice`.
- Intended integration baseline: `task902-voice-integration` at `808de7eb72a5db1bc4e8e247c0f7dbc1e1628135` (unchanged).
- Replit source provenance: local `main` HEAD `f367a6351cbdba07257fc0088e91dfc4d55d5166`, clean worktree; latest Task 902 commit has parent `784ce7cb8c063739edfe03689db56df85e4578de`.
- The local Replit commit graph was not uploaded. This root commit includes only the allowlisted source snapshot below.
- No protected `FULL_REZZ`/`FullRezz` paths, `.agents` memory, Replit workflow config, audio recordings, installers, models, databases, or generated binaries are included.
- The existing integration baseline's protected tree was not edited; this handoff branch is delta-only and omits protected paths.

## Included files and SHA-256

| File | SHA-256 |
|---|---|
| `artifacts/api-server/src/lib/voice-generation-audit.test.ts` | `684641f54a07740b272de881fe2b4effa8735a29a92241dbb7ed302c2bf468bc` |
| `artifacts/api-server/src/lib/voice-generation-audit.ts` | `c07872f321e68ac0e2e1b7474b5fcac66894eb3bd643cab869ed7e3546d8847c` |
| `artifacts/api-server/src/lib/voice-profile-library.test.ts` | `b67a8e5a31e53cddbd56f6851186e21ce61108823d09f9f0abb0b9ef0cdddcee` |
| `artifacts/api-server/src/lib/voice-profile-library.ts` | `477ea2c1dd359eafd85ba1d7f112c634915885f501a78c1f16b6d828438068af` |
| `artifacts/api-server/src/lib/voice-render-store.db.test.ts` | `86e5d6cd9638039df20a8fdac118548bdbedf2baf5143b126927d3cdf29717e1` |
| `artifacts/api-server/src/lib/voice-render-store.ts` | `bff90574d67e32fd4b6174b25257978050f6ebd687a6c4ef8095309dee1935e2` |
| `artifacts/api-server/src/lib/voice-worker.test.ts` | `214423f3c6e05f005968ec5376f87a5f5a7d40523ea2c2a0c31eff0387cbf665` |
| `artifacts/api-server/src/lib/voice-worker.ts` | `4dc6036e65f61eb2129ef7eeeba9f3681e49f0203b71cd23f8361a902d48d98d` |
| `artifacts/api-server/src/routes/voice-profile-worker.test.ts` | `9328b26841b26d0d927a0aad85795528ab8a1a3e723532f6e77d48c0d9e9fc04` |
| `artifacts/api-server/src/routes/voice-profiles.ts` | `2cf2fbccfcbbd5848743601d7085be672d41c4958a4e897eb8ec15156935615c` |
| `artifacts/engram/src/components/voice-profile-source-library.tsx` | `9d0d427350d12fa2ac70c0687a52653673f69902efc7ff0b68c922de81a3d777` |
| `artifacts/engram/src/lib/local-audio.test.ts` | `2bc867c18feec296de38b5a412e8338d4644347544d6187e3091cdaf8c846a0a` |
| `artifacts/engram/src/lib/local-audio.ts` | `2f63b0a3d46fe2b1e60fc0356b1c172cc4580d841bfe04d24a35b48899322a3c` |
| `artifacts/engram/src/pages/voice-chat.test.tsx` | `a6d0cfa1e22662ae1da754c69f54ac9ad03c88953e53bf0ca3c1c3d1b64ace36` |
| `artifacts/engram/src/pages/voice-chat.tsx` | `5de6929b04ccb787aeeb606fbb9d1ed4485ad7ea314e0155c89801b9a65c6317` |
| `artifacts/engram/src/pages/voice-profiles.test.tsx` | `8a26b464f474fc44838aa10ff775aa9994c6859e67647bae438b0721e5d85f1a` |
| `artifacts/engram/src/pages/voice-profiles.tsx` | `c30242bacd78005bd4c910750670d3e5628ddb1d6dd4c03093763f5b88bc7484` |
| `integration/voice-profile/LIVE_CALL_CONTRACT.md` | `c8373fc6262b46bfb433793a444bf26294a8771027455cf2f216a1c093eb7f64` |
| `integration/voice-profile/schemas/render_task.schema.json` | `98811cff4b766d169b8b1bed404c15aac10facef55c192bb0e9e03949e6ec626` |
| `voice-profiles/Rebecca_Final_Audited_Voice_Profile.json` | `8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29` |
| `voice-profiles/task902/Ch-IO-crew-voice-profiles-draft.md` | `570ab7e3c6a4b207f3da7b48863ed5a70d749b36aff274b3cb6471b06da9aea4` |
| `voice-profiles/task902/README.md` | `df708eb6d082fd274a3864e95c1e67b5982b9fa65bb4f63937e282f9ae07cd4d` |
| `voice-profiles/task902/manifest.json` | `e84940b6e97dbbac8b4c676fd3bea3aa81f4e18788754ca2b29208ca3774f61f` |
| `voice-profiles/task902/verify_sources.py` | `94971364db7f9f5408c0a2121b8fe10c0140c2160990450caaf04e23be24ff5e` |
| `integration/voice-profile/route-registration.patch` | `2d81d179d4f6624ad8d12184d31a83ede6d15beabcd26c631a065b42b00353c6` |

## Source provenance and validation

- Rebecca profile source: exact bytes verified at SHA-256 `8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29`; profile ID `voice_57373fea79f3473e`, revision 2. Audit metadata is not likeness approval; human listening review remains pending and Windows execution is unverified.
- Crew draft source: exact bytes verified at SHA-256 `570ab7e3c6a4b207f3da7b48863ed5a70d749b36aff274b3cb6471b06da9aea4`; Sasha Yakovleva, T-Bug, Arezo, and Ilex remain revision 1, draft-only, unaudited, and unbound.
- Recorded fixture/API tests: 21 passed across the independent worker and profile-library suites; 8 passed across voice-chat and local-audio suites. Workspace typecheck and `git diff --check` passed. These are fixture/mock tests, not neural inference, live microphone, or audible playback evidence.
- Real local ASR/F5/Vocos inference, narration acceptance, and complete live-call acceptance remain blocked on the independent Windows Studio runtime, verified local profile registration/reference, and Ch-IO authenticated owner/binding bridge.

## Integration notes

- Apply the route registration hunk in `integration/voice-profile/route-registration.patch` to the baseline router. The baseline currently lacks the independent voice route and worker modules; this patch only adds the generic voice router import/mount and does not change existing integrations.
- Keep `CHIO_VOICE_HOST_TOKEN` server-side. Ch-IO must authenticate the account and read back its writable, non-archival continuation before selecting an approved profile. The companion must not bind accounts or trust client owner/profile claims.
- The live-call worker stays loopback-only, no cloud/browser speech fallback. Local Windows paths and readiness checks are documented in `voice-profiles/task902/README.md`.
- Do not use this branch as a reason to edit, replace, extract, or redistribute any protected component. The base branch remains the source of protected content.
