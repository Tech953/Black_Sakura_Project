import { describe, expect, it } from "vitest";
import { HOST_VOICE_MAX_SPEECH_SEGMENTS, splitHostSpeechText } from "./voice-call-jobs";

describe("live-call speech segmentation", () => {
  it("keeps a short reply in one utterance", () => {
    expect(splitHostSpeechText("Easy, choom. Let us talk.")).toEqual({
      chunks: ["Easy, choom. Let us talk."],
      truncated: false,
    });
  });

  it("splits long replies on sentence and word boundaries within 800 characters", () => {
    const sentence = `${"word ".repeat(60)}end.`.replace(/\s+/g, " ").trim();
    const { chunks, truncated } = splitHostSpeechText(`${sentence} ${sentence} ${sentence}`);
    expect(truncated).toBe(false);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(800);
    }
    expect(chunks.join(" ")).toBe(`${sentence} ${sentence} ${sentence}`);
  });

  it("bounds long replies to the segment limit and reports truncation", () => {
    const long = Array.from({ length: 20 }, (_, index) => `Sentence number ${index + 1} ${"x".repeat(300)}.`).join(" ");
    const { chunks, truncated } = splitHostSpeechText(long);
    expect(truncated).toBe(true);
    expect(chunks).toHaveLength(HOST_VOICE_MAX_SPEECH_SEGMENTS);
    expect(chunks.every((chunk) => chunk.length <= 800)).toBe(true);
  });

  it("returns no chunks for empty text", () => {
    expect(splitHostSpeechText("   \n ")).toEqual({ chunks: [], truncated: false });
  });
});
