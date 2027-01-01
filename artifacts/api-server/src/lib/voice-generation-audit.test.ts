import { describe, expect, it } from "vitest";
import {
  evaluateVoiceGenerationAudit,
  storedVoiceGenerationAudit,
} from "./voice-generation-audit";

const sha256 = "a".repeat(64);
const expected = {
  profileId: "voice_57373fea79f3473e",
  text: "Non-canon archive simulation. Easy, choom. Big attitude.",
};
const validAudit = {
  id: "gen_0123456789abcdef",
  profile_id: expected.profileId,
  status: "ready_for_listening_review",
  generation_performed: true,
  duration_seconds: 4.2,
  sample_rate_hz: 24_000,
  spoken_text: expected.text,
  word_check: { audio_sha256: sha256, passed: true, word_error_rate: 0 },
  files: [{ name: "generated.wav", sha256, bytes: 201_600 }],
  renderer: { name: "f5" },
  model_manifest: { model: "f5-local", workspace_root: "C:/private/models" },
  local_path: "must-not-be-returned",
};

describe("voice generation audit evaluation", () => {
  it("passes the full integrity contract without implying human approval", () => {
    const result = evaluateVoiceGenerationAudit(validAudit, expected);
    expect(result.passed).toBe(true);
    expect(result.checks.every((check) => check.passed)).toBe(true);
    expect(result.warnings.join(" ")).toMatch(/human approval/i);
  });

  it("fails closed when generation identity, exact text, or ASR hash differs", () => {
    const result = evaluateVoiceGenerationAudit({
      ...validAudit,
      profile_id: "voice_0000000000000000",
      spoken_text: "Different output",
      word_check: { audio_sha256: "b".repeat(64), passed: true },
    }, expected);
    expect(result.passed).toBe(false);
    expect(result.checks.filter((check) => !check.passed).map((check) => check.id))
      .toEqual(["profile-match", "spoken-text", "word-check-hash"]);
    expect(result.integrityPassed).toBe(false);
  });

  it("keeps generated audio reviewable when ASR fails while marking the audit non-passing", () => {
    const result = evaluateVoiceGenerationAudit({
      ...validAudit,
      word_check: { audio_sha256: sha256, passed: false, word_error_rate: 0.3 },
    }, expected);
    expect(result.integrityPassed).toBe(true);
    expect(result.passed).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/spoken-word check/i);
  });

  it("stores audited hashes and metadata without local filesystem paths", () => {
    const result = storedVoiceGenerationAudit(validAudit);
    expect(result.id).toBe(validAudit.id);
    expect(result.profileId).toBe(expected.profileId);
    expect(result.files).toEqual([{ name: "generated.wav", sha256, bytes: 201_600 }]);
    expect(result).not.toHaveProperty("local_path");
    expect(JSON.stringify(result)).not.toContain("C:/private/models");
  });
});
