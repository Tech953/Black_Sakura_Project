export const LOCAL_ASR_SAMPLE_RATE = 16_000;
export const MAX_UTTERANCE_SECONDS = 30;
const MIN_UTTERANCE_SECONDS = 0.35;
const END_OF_UTTERANCE_SILENCE_MS = 900;
const SPEECH_RMS_THRESHOLD = 0.018;
const SILENCE_RMS_THRESHOLD = 0.009;

export function downsampleMono(input: Float32Array, inputRate: number): Float32Array {
  if (!Number.isFinite(inputRate) || inputRate < LOCAL_ASR_SAMPLE_RATE) {
    throw new Error("The microphone sample rate is unsupported.");
  }
  const outputLength = Math.floor(input.length * LOCAL_ASR_SAMPLE_RATE / inputRate);
  const output = new Float32Array(outputLength);
  const ratio = inputRate / LOCAL_ASR_SAMPLE_RATE;
  for (let index = 0; index < outputLength; index += 1) {
    const position = index * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const fraction = position - left;
    output[index] = input[left] * (1 - fraction) + input[right] * fraction;
  }
  return output;
}

export function encodePcm16Wav(samples: Float32Array): Blob {
  const dataBytes = samples.length * 2;
  const bytes = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(bytes);
  const writeAscii = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index += 1) {
      view.setUint8(offset + index, text.charCodeAt(index));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, LOCAL_ASR_SAMPLE_RATE, true);
  view.setUint32(28, LOCAL_ASR_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  for (let index = 0; index < samples.length; index += 1) {
    const clipped = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(44 + index * 2, clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff, true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

export async function captureLocalUtterance(
  signal: AbortSignal,
  onDuration?: (seconds: number) => void,
): Promise<Blob> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("This device does not provide microphone capture.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  if (signal.aborted) {
    stream.getTracks().forEach((track) => track.stop());
    throw new DOMException("Capture canceled.", "AbortError");
  }

  let context: AudioContext;
  try {
    context = new AudioContext({ latencyHint: "interactive" });
  } catch {
    stream.getTracks().forEach((track) => track.stop());
    throw new Error("The browser could not open local microphone processing.");
  }

  return new Promise<Blob>((resolve, reject) => {
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(4096, Math.max(1, source.channelCount), 1);
    const mute = context.createGain();
    mute.gain.value = 0;
    const chunks: Float32Array[] = [];
    const maxInputSamples = Math.ceil(context.sampleRate * MAX_UTTERANCE_SECONDS);
    let inputSamples = 0;
    let voiced = false;
    let quietMs = 0;
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      processor.onaudioprocess = null;
      try { source.disconnect(); } catch { /* Already disconnected. */ }
      try { processor.disconnect(); } catch { /* Already disconnected. */ }
      try { mute.disconnect(); } catch { /* Already disconnected. */ }
      stream.getTracks().forEach((track) => track.stop());
      void context.close().catch(() => undefined);
    };

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        reject(error);
        return;
      }
      const joined = new Float32Array(inputSamples);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
      }
      const pcm = downsampleMono(joined, context.sampleRate);
      if (pcm.length < LOCAL_ASR_SAMPLE_RATE * MIN_UTTERANCE_SECONDS) {
        reject(new Error("No clear speech was captured. Try again and speak closer to the microphone."));
        return;
      }
      resolve(encodePcm16Wav(pcm));
    };

    const abort = () => finish(new DOMException("Capture canceled.", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    processor.onaudioprocess = (event) => {
      if (settled) return;
      const frames = event.inputBuffer.length;
      const remaining = maxInputSamples - inputSamples;
      const count = Math.min(frames, remaining);
      const mono = new Float32Array(count);
      let sumSquares = 0;
      for (let frame = 0; frame < count; frame += 1) {
        let value = 0;
        for (let channel = 0; channel < event.inputBuffer.numberOfChannels; channel += 1) {
          value += event.inputBuffer.getChannelData(channel)[frame] ?? 0;
        }
        value /= Math.max(1, event.inputBuffer.numberOfChannels);
        mono[frame] = value;
        sumSquares += value * value;
      }
      chunks.push(mono);
      inputSamples += count;
      const duration = inputSamples / context.sampleRate;
      onDuration?.(duration);

      const rms = Math.sqrt(sumSquares / Math.max(1, count));
      if (rms >= SPEECH_RMS_THRESHOLD) {
        voiced = true;
        quietMs = 0;
      } else if (voiced && rms < SILENCE_RMS_THRESHOLD) {
        quietMs += count * 1000 / context.sampleRate;
      } else {
        quietMs = 0;
      }

      if (inputSamples >= maxInputSamples ||
          (voiced && quietMs >= END_OF_UTTERANCE_SILENCE_MS)) {
        finish();
      }
    };

    source.connect(processor);
    processor.connect(mute);
    mute.connect(context.destination);
  });
}
