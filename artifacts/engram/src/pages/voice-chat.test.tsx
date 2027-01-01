import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VoiceChat from "./voice-chat";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  createConversation: vi.fn(),
  invalidateQueries: vi.fn(),
  captureLocalUtterance: vi.fn(),
  getToken: vi.fn(async () => "fixture-token"),
  engrams: [] as Array<{ id: number; name: string; symbol: string }>,
}));

vi.mock("@clerk/react", () => ({
  useAuth: () => ({ getToken: apiMocks.getToken }),
}));

vi.mock("@workspace/api-client-react", () => ({
  useCreateOpenaiConversation: () => ({
    mutateAsync: apiMocks.createConversation,
    isPending: false,
  }),
  useListEngrams: () => ({ data: apiMocks.engrams, isLoading: false, isError: false }),
  useListOpenaiConversations: () => ({ data: [], isLoading: false, isError: false }),
  getListOpenaiConversationsQueryKey: () => ["openai-conversations"],
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: apiMocks.invalidateQueries }),
}));

vi.mock("@/lib/local-audio", () => ({
  MAX_UTTERANCE_SECONDS: 30,
  captureLocalUtterance: apiMocks.captureLocalUtterance,
}));

const verifiedAudioBytes = Buffer.from("RIFF-verified-live-voice-fixture");
const verifiedAudioSha = createHash("sha256").update(verifiedAudioBytes).digest("hex");
const assistantMessageId = 77;

class FakeAudio {
  static played = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  paused = true;
  constructor(public src: string) {}
  play() {
    FakeAudio.played += 1;
    this.paused = false;
    setTimeout(() => this.onended?.(), 0);
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;
let originalCreateObjectURL: typeof URL.createObjectURL | undefined;
let originalRevokeObjectURL: typeof URL.revokeObjectURL | undefined;

function mountVoiceChat() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(VoiceChat)));
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function settleUntil(check: () => boolean, attempts = 40) {
  for (let attempt = 0; attempt < attempts && !check(); attempt += 1) await settle();
}

async function startConversation() {
  const button = container.querySelector<HTMLButtonElement>('[data-testid="button-call-start"]');
  expect(button).not.toBeNull();
  await act(async () => { button!.click(); await Promise.resolve(); });
}

function consentToMicrophone() {
  const checkbox = container.querySelector<HTMLInputElement>('[data-testid="checkbox-local-microphone-consent"]')!;
  act(() => checkbox.click());
}

function typeMessage(text: string) {
  const input = container.querySelector<HTMLInputElement>('[data-testid="input-voice-message"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const NOT_READY_HOST_STATUS = {
  speechReady: false,
  localOnly: true,
  engramId: null,
  reason: "No approved Rebecca voice binding exists for this account.",
};

const READY_HOST_STATUS = {
  speechReady: true,
  localOnly: true,
  engramId: 580,
  profileId: "voice_57373fea79f3473e",
  revision: 2,
  reason: "The approved local Rebecca voice is ready. Human listening review remains pending.",
  humanListeningReview: "pending",
  automaticallyApproved: false,
};

function installFetch(capabilities: Record<string, unknown>, hostStatus: Record<string, unknown> = NOT_READY_HOST_STATUS) {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/api/voice-call/capabilities")) {
      return Response.json(capabilities);
    }
    if (url.endsWith("/api/voice-call/host/status")) {
      return Response.json(hostStatus);
    }
    if (url.endsWith("/api/voice-profile-worker/transcribe")) {
      return Response.json({ text: "Hello from local ASR", source: "local", engine: "fixture" });
    }
    if (url.endsWith("/api/openai/conversations/42/messages")) {
      return new Response(
        `data: ${JSON.stringify({ content: "Reply from ENGRAM." })}\n\ndata: {"done":true}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    if (url.endsWith("/api/openai/conversations/42")) {
      return Response.json({
        id: 42,
        messages: [
          { id: 76, role: "user", content: "Hello Rebecca" },
          {
            id: assistantMessageId,
            role: "assistant",
            content: "Reply from ENGRAM.",
            speakerEngramId: 580,
          },
        ],
      });
    }
    if (url.endsWith("/api/voice-call/host/jobs") && method === "POST") {
      return Response.json({
        jobId: "call_fixture",
        status: "processing",
        createdAt: "2026-01-01T00:00:00.000Z",
        segmentCount: 1,
        truncated: false,
      }, { status: 202 });
    }
    if (url.endsWith("/api/voice-call/host/jobs/call_fixture") && method === "GET") {
      return Response.json({
        jobId: "call_fixture",
        status: "completed",
        segmentCount: 1,
        segments: [{
          index: 0,
          generationId: "gen_0123456789abcdef",
          audioSha256: verifiedAudioSha,
          durationSeconds: 1.2,
          audioUrl: "/api/voice-call/host/jobs/call_fixture/audio/0",
        }],
      });
    }
    if (url.endsWith("/api/voice-call/host/jobs/call_fixture/audio/0")) {
      return new Response(new Uint8Array(verifiedAudioBytes), { headers: { "Content-Type": "audio/wav" } });
    }
    if (url.endsWith("/api/voice-call/host/jobs/call_fixture/cancel")) {
      return Response.json({ jobId: "call_fixture", status: "canceling" });
    }
    throw new Error(`Unexpected request: ${url} ${method}`);
  });
  vi.stubGlobal("fetch", fetchMock);
}

const LOCAL_CAPABILITIES = {
  protocolVersion: "1.0.0",
  localOnly: true,
  noExternalFallback: true,
  transcription: { available: true, engine: "fixture-asr" },
  synthesis: {
    available: true,
    engine: "f5-vocos",
    profileBound: false,
    reason: "No authenticated writable continuation binding is available.",
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  apiMocks.engrams = [];
  apiMocks.createConversation.mockResolvedValue({ id: 42 });
  apiMocks.invalidateQueries.mockResolvedValue(undefined);
  apiMocks.captureLocalUtterance.mockResolvedValue(new Blob(["fixture-wav"], { type: "audio/wav" }));
  FakeAudio.played = 0;
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => "blob:verified-live-voice");
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal("Audio", FakeAudio);
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (originalCreateObjectURL) URL.createObjectURL = originalCreateObjectURL;
  else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  if (originalRevokeObjectURL) URL.revokeObjectURL = originalRevokeObjectURL;
  else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
});

describe("local voice-chat pipeline", () => {
  it("checks local-only readiness and never probes browser speech APIs", async () => {
    installFetch(LOCAL_CAPABILITIES);
    Object.defineProperty(window, "SpeechRecognition", {
      configurable: true,
      get() { throw new Error("Browser speech recognition must not be accessed."); },
    });
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      get() { throw new Error("Browser speech synthesis must not be accessed."); },
    });

    mountVoiceChat();
    await settleUntil(() => (container.querySelector('[data-testid="status-local-render"]')?.textContent ?? "")
      .includes("No approved Rebecca voice binding"));

    expect(container.querySelector('[data-testid="status-local-speech"]')?.textContent)
      .toContain("Local transcription is ready");
    expect(container.querySelector('[data-testid="status-local-render"]')?.textContent)
      .toContain("No profile ID or ENGRAM ID is guessed");
    expect(container.querySelector('[data-testid="status-local-render"]')?.textContent)
      .toContain("No approved Rebecca voice binding");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("captures only after consent, transcribes locally, and sends only the transcript to chat", async () => {
    installFetch(LOCAL_CAPABILITIES);
    mountVoiceChat();
    await settle();
    await startConversation();
    consentToMicrophone();

    const listen = container.querySelector<HTMLButtonElement>('[data-testid="button-listen-resume"]')!;
    expect(listen.disabled).toBe(false);
    await act(async () => { listen.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await settle();

    const transcription = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/api/voice-profile-worker/transcribe"));
    expect(transcription).toBeDefined();
    expect(transcription?.[1]).toMatchObject({
      method: "POST",
      headers: {
        "Content-Type": "audio/wav",
        "X-Transcription-Language": "en",
      },
    });
    expect(transcription?.[1]?.body).toBeInstanceOf(Blob);
    expect(container.textContent).toContain("Hello from local ASR");
    expect(container.textContent).toContain("Reply from ENGRAM.");

    const chatRequest = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/api/openai/conversations/42/messages"));
    expect(chatRequest?.[1]?.body).toBe(
      JSON.stringify({ content: "Hello from local ASR", language: "en" }),
    );
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/api/voice-call/host/jobs"))).toBe(false);
    expect(FakeAudio.played).toBe(0);
  });

  it("keeps microphone disabled when local worker capability is unavailable", async () => {
    installFetch({
      protocolVersion: "1.0.0",
      localOnly: true,
      noExternalFallback: true,
      transcription: { available: false, reason: "Install the local Windows Studio runtime." },
      synthesis: { available: false, profileBound: false },
    });
    mountVoiceChat();
    await settle();
    await startConversation();
    consentToMicrophone();

    expect(container.querySelector('[data-testid="status-local-speech"]')?.textContent)
      .toContain("Install the local Windows Studio runtime.");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="button-listen-resume"]')?.disabled).toBe(true);
    expect(apiMocks.captureLocalUtterance).not.toHaveBeenCalled();
  });

  it("does not send microphone turns to an ENGRAM without authenticated continuation authorization", async () => {
    installFetch(LOCAL_CAPABILITIES);
    apiMocks.engrams = [{ id: 88, name: "Fixture ENGRAM", symbol: "◇" }];
    mountVoiceChat();
    await settle();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="button-persona-88"]')!.click());
    await startConversation();
    consentToMicrophone();

    expect(container.querySelector('[data-testid="status-local-speech"]')?.textContent)
      .toContain("restricted to PYRI");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="button-listen-resume"]')?.disabled).toBe(true);
    expect(apiMocks.captureLocalUtterance).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/api/voice-call/host/jobs"))).toBe(false);
  });

  it("aborts capture when the user ends the conversation", async () => {
    installFetch(LOCAL_CAPABILITIES);
    let captureSignal: AbortSignal | undefined;
    apiMocks.captureLocalUtterance.mockImplementation((_signal: AbortSignal) => {
      captureSignal = _signal;
      return new Promise(() => undefined);
    });
    mountVoiceChat();
    await settle();
    await startConversation();
    consentToMicrophone();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="button-listen-resume"]')!.click();
      await Promise.resolve();
    });

    expect(captureSignal?.aborted).toBe(false);
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="button-call-stop"]')!.click());
    expect(captureSignal?.aborted).toBe(true);
    expect(container.textContent).toContain("Channel idle");
  });

  it("speaks the completed reply through the authenticated bridge and verifies the WAV hash", async () => {
    installFetch(LOCAL_CAPABILITIES, READY_HOST_STATUS);
    apiMocks.engrams = [{ id: 580, name: "Rebecca", symbol: "R" }];
    mountVoiceChat();
    await settle();
    expect(container.querySelector('[data-testid="badge-voice-ready-580"]')?.textContent).toContain("Voice ready");
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="button-persona-580"]')!.click());
    await startConversation();
    consentToMicrophone();

    expect(container.querySelector('[data-testid="status-local-speech"]')?.textContent)
      .toContain("Local transcription and spoken replies are ready for Rebecca");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="button-listen-resume"]')?.disabled).toBe(false);

    typeMessage("Hello Rebecca");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="button-message-send"]')!.click();
      await Promise.resolve();
    });
    await settleUntil(() => FakeAudio.played > 0 && !container.textContent?.includes("Speaking locally"));

    const jobRequest = fetchMock.mock.calls.find(([input, init]) =>
      String(input).endsWith("/api/voice-call/host/jobs") && (init?.method ?? "").toUpperCase() === "POST");
    expect(jobRequest).toBeDefined();
    expect(jobRequest?.[1]?.body).toBe(JSON.stringify({ conversationId: 42, messageId: assistantMessageId }));
    const jobHeaders = jobRequest?.[1]?.headers as Headers;
    expect(jobHeaders.get("authorization")).toBe("Bearer fixture-token");

    const audioRequest = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/api/voice-call/host/jobs/call_fixture/audio/0"));
    expect(audioRequest).toBeDefined();
    const audioHeaders = audioRequest?.[1]?.headers as Headers;
    expect(audioHeaders.get("authorization")).toBe("Bearer fixture-token");
    expect(FakeAudio.played).toBe(1);
    expect(URL.revokeObjectURL).toHaveBeenCalled();
  });

  it("does not post a speech job when the account has no approved voice binding", async () => {
    installFetch(LOCAL_CAPABILITIES, { ...NOT_READY_HOST_STATUS, engramId: 580, reason: "The imported voice profile metadata does not match the audited Rebecca source." });
    apiMocks.engrams = [{ id: 580, name: "Rebecca", symbol: "R" }];
    mountVoiceChat();
    await settle();
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="button-persona-580"]')!.click());
    await settle();
    await startConversation();
    typeMessage("Hello Rebecca");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="button-message-send"]')!.click();
      await Promise.resolve();
    });
    await settle();
    await settle();

    expect(container.querySelector('[data-testid="status-local-render"]')?.textContent)
      .toContain("The imported voice profile metadata does not match");
    expect(container.querySelector<HTMLButtonElement>('[data-testid="button-listen-resume"]')?.disabled).toBe(true);
    expect(fetchMock.mock.calls.some(([input, init]) =>
      String(input).endsWith("/api/voice-call/host/jobs") && (init?.method ?? "").toUpperCase() === "POST")).toBe(false);
    expect(FakeAudio.played).toBe(0);
  });
});
