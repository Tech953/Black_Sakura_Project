// @vitest-environment node
import { describe, expect, it } from "vitest";
import { downsampleMono, encodePcm16Wav, LOCAL_ASR_SAMPLE_RATE } from "./local-audio";

describe("local voice capture audio format", () => {
  it("resamples mono input to 16 kHz", () => {
    const input = new Float32Array(48_000).fill(0.25);
    const output = downsampleMono(input, 48_000);
    expect(output).toHaveLength(LOCAL_ASR_SAMPLE_RATE);
    expect(output[0]).toBeCloseTo(0.25);
    expect(output.at(-1)).toBeCloseTo(0.25);
  });

  it("encodes little-endian mono signed 16-bit PCM WAV", async () => {
    const blob = encodePcm16Wav(new Float32Array([0, -1, 1]));
    const bytes = new DataView(await blob.arrayBuffer());
    expect(blob.type).toBe("audio/wav");
    expect(bytes.getUint32(24, true)).toBe(16_000);
    expect(bytes.getUint16(22, true)).toBe(1);
    expect(bytes.getUint16(34, true)).toBe(16);
    expect(bytes.getInt16(46, true)).toBe(-32_768);
    expect(bytes.getInt16(48, true)).toBe(32_767);
  });

  it("rejects unsupported source rates rather than claiming a valid 16 kHz WAV", () => {
    expect(() => downsampleMono(new Float32Array(100), 8_000))
      .toThrow("The microphone sample rate is unsupported.");
  });
});
