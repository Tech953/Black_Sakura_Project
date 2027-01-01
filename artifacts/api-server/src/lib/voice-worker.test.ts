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
  "ENGRAM_VOICE_BRIDGE",
  "ENGRAM_VOICE_RUNTIME_ROOT",
  "ENGRAM_VOICE_PYTHON",
  "ENGRAM_VOICE_WORKSPACE",
  "ENGRAM_VOICE_MODEL_ROOT",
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
    process.env.ENGRAM_VOICE_BRIDGE = "/voice-bridge";
    process.env.ENGRAM_VOICE_RUNTIME_ROOT = "/runtime";
    process.env.ENGRAM_VOICE_PYTHON = "/python";
    process.env.ENGRAM_VOICE_WORKSPACE = "/workspace";
    process.env.ENGRAM_VOICE_MODEL_ROOT = "/models";

    expect(voiceWorkerUnavailableReason()).toContain("loopback-only");
    expect(getVoiceWorkerConfig()).toBeNull();
  });

  it("fails closed when the bundled runtime paths are not configured", async () => {
    process.env.HOST = "127.0.0.1";
    process.env.VOICE_STUDIO_LOCAL_ONLY = "1";
    delete process.env.ENGRAM_VOICE_BRIDGE;
    delete process.env.ENGRAM_VOICE_RUNTIME_ROOT;
    delete process.env.ENGRAM_VOICE_PYTHON;
    delete process.env.ENGRAM_VOICE_WORKSPACE;
    delete process.env.ENGRAM_VOICE_MODEL_ROOT;

    expect(voiceWorkerUnavailableReason()).toContain("built-in voice runtime");
    await expect(runVoiceTask("health")).rejects.toThrow("not configured");
    await expect(readVerifiedVoiceAudio("gen_0123456789abcdef", "a".repeat(64)))
      .rejects.toThrow("not configured");
  });

  it("rejects incomplete bundled runtime paths before spawning Python", async () => {
    process.env.HOST = "127.0.0.1";
    process.env.VOICE_STUDIO_LOCAL_ONLY = "1";
    process.env.ENGRAM_VOICE_BRIDGE = "/missing/voice-bridge";
    process.env.ENGRAM_VOICE_RUNTIME_ROOT = "/missing/full-rezz";
    process.env.ENGRAM_VOICE_PYTHON = "/missing/python";
    process.env.ENGRAM_VOICE_WORKSPACE = "/missing/workspace";
    process.env.ENGRAM_VOICE_MODEL_ROOT = "/missing/models";

    expect(getVoiceWorkerConfig()).not.toBeNull();
    await expect(runVoiceTask("health")).rejects.toThrow("runtime is incomplete");
  });
});
