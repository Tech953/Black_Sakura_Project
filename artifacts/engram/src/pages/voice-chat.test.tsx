import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VoiceChat from "./voice-chat";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({
  createConversation: vi.fn(),
  invalidateQueries: vi.fn(),
  captureLocalUtterance: vi.fn(),
  engrams: [] as Array<{ id: number; name: string; symbol: string }>,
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

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

function mountVoiceChat() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(VoiceChat)));
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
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

function installFetch(capabilities: Record<string, unknown>) {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/voice-call/capabilities")) {
      return Response.json(capabilities);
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
    throw new Error(`Unexpected request: ${url} ${init?.method ?? "GET"}`);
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
  apiMocks.engrams = [];
  apiMocks.createConversation.mockResolvedValue({ id: 42 });
  apiMocks.invalidateQueries.mockResolvedValue(undefined);
  apiMocks.captureLocalUtterance.mockResolvedValue(new Blob(["fixture-wav"], { type: "audio/wav" }));
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
    await settle();

    expect(container.querySelector('[data-testid="status-local-speech"]')?.textContent)
      .toContain("Local transcription is ready");
    expect(container.querySelector('[data-testid="status-local-render"]')?.textContent)
      .toContain("no profile ID or ENGRAM ID will be guessed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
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
    expect(chatRequest?.[1]?.body).toBe(JSON.stringify({ content: "Hello from local ASR" }));
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/voice-call/jobs"))).toBe(false);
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
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/voice-call/jobs"))).toBe(false);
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
});
