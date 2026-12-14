import { afterEach, describe, expect, it } from "vitest";
import {
  getVoiceWorkerConfig,
  readVerifiedVoiceAudio,
  runVoiceTask,
  voiceWorkerUnavailableReason,
} from "./voice-worker";

const keys = [
  "HOST",
  "VOICE_STUDIO_LOCAL_ONLY",
  "VOICE_STUDIO_ROOT",
  "VOICE_STUDIO_APP_ROOT",
  "VOICE_STUDIO_PYTHON",
  "VOICE_STUDIO_WORKSPACE",
  "VOICE_STUDIO_MODEL_ROOT",
] as const;
const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of keys) {
    const value = original[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("local voice worker configuration", () => {
  it("does not enable rendering in a hosted API process", () => {
    process.env.HOST = "0.0.0.0";
    process.env.VOICE_STUDIO_ROOT = "/studio";
    process.env.VOICE_STUDIO_APP_ROOT = "/studio/app";
    process.env.VOICE_STUDIO_PYTHON = "/python";
    process.env.VOICE_STUDIO_WORKSPACE = "/workspace";
    process.env.VOICE_STUDIO_MODEL_ROOT = "/models";

    expect(voiceWorkerUnavailableReason()).toContain("loopback-only");
    expect(getVoiceWorkerConfig()).toBeNull();
  });

  it("fails closed when the desktop runtime paths are not configured", async () => {
    process.env.HOST = "127.0.0.1";
    process.env.VOICE_STUDIO_LOCAL_ONLY = "1";
    delete process.env.VOICE_STUDIO_ROOT;

    expect(voiceWorkerUnavailableReason()).toContain("Install Voice Profile Studio");
    await expect(runVoiceTask("health")).rejects.toThrow("not configured");
    await expect(readVerifiedVoiceAudio("gen_0123456789abcdef", "a".repeat(64)))
      .rejects.toThrow("not configured");
  });

  it("rejects incomplete local package paths before spawning Python", async () => {
    process.env.HOST = "127.0.0.1";
    process.env.VOICE_STUDIO_LOCAL_ONLY = "1";
    process.env.VOICE_STUDIO_ROOT = "/missing/voice-studio";
    process.env.VOICE_STUDIO_APP_ROOT = "/missing/voice-studio/app";
    process.env.VOICE_STUDIO_PYTHON = "/missing/python";
    process.env.VOICE_STUDIO_WORKSPACE = "/missing/workspace";
    process.env.VOICE_STUDIO_MODEL_ROOT = "/missing/models";

    expect(getVoiceWorkerConfig()).not.toBeNull();
    await expect(runVoiceTask("health")).rejects.toThrow("runtime is incomplete");
  });
});
