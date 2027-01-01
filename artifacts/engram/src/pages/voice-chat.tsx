import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/react";
import { useCreateOpenaiConversation, useListEngrams, useListOpenaiConversations, getListOpenaiConversationsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { AlertCircle, AudioLines, Check, LoaderCircle, Mic, MicOff, Radio, Send, VolumeX } from "lucide-react";
import { captureLocalUtterance, MAX_UTTERANCE_SECONDS } from "@/lib/local-audio";
import { resolveReplyLanguage } from "@/i18n";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const HOST_POLL_MS = 1000;
const HOST_POLL_TIMEOUT_MS = 25 * 60 * 1000;

type Turn = { role: "user" | "assistant"; content: string };
type LocalSpeechCapabilities = {
  protocolVersion?: string;
  localOnly?: boolean;
  noExternalFallback?: boolean;
  transcription?: { available?: boolean; reason?: string };
  synthesis?: { available?: boolean; profileBound?: boolean; reason?: string };
};
type HostVoiceStatus = {
  speechReady?: boolean;
  localOnly?: boolean;
  engramId?: number | null;
  profileId?: string;
  revision?: number;
  reason?: string;
  humanListeningReview?: string;
  automaticallyApproved?: boolean;
};
type HostVoiceJob = {
  jobId: string;
  status: "pending" | "processing" | "completed" | "failed" | "canceled";
  error?: string | null;
  segmentCount?: number;
  segments?: Array<{
    index: number;
    generationId: string;
    audioSha256: string;
    durationSeconds: number | null;
    audioUrl: string;
  }>;
};

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function playVerifiedWav(
  buffer: ArrayBuffer,
  signal: AbortSignal,
  onAudio: (audio: HTMLAudioElement | null) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof Audio === "undefined" || typeof URL.createObjectURL !== "function") {
      reject(new Error("This browser cannot play local WAV audio."));
      return;
    }
    const url = URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
    const audio = new Audio(url);
    onAudio(audio);
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      audio.onended = null;
      audio.onerror = null;
      try { audio.pause(); } catch { /* Already stopped. */ }
      try { URL.revokeObjectURL(url); } catch { /* Already released. */ }
      onAudio(null);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(new DOMException("Playback canceled.", "AbortError"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    audio.onended = () => finish();
    audio.onerror = () => finish(new Error("The browser could not play the verified local WAV."));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const played = audio.play();
      if (played && typeof played.catch === "function") {
        void played.catch(() => finish(new Error("Audio playback was blocked by the browser.")));
      }
    } catch {
      finish(new Error("Audio playback was blocked by the browser."));
    }
  });
}

const COMMON_SPEECH_LANGUAGES = [
  "en-US", "en-GB", "en-CA", "en-AU", "es-ES", "es-MX", "fr-FR", "fr-CA",
  "de-DE", "it-IT", "pt-BR", "pt-PT", "ja-JP", "ko-KR", "zh-CN", "zh-TW",
  "hi-IN", "ar-SA", "ru-RU", "nl-NL", "sv-SE", "pl-PL",
];

function languageLabel(language: string) {
  try {
    return new Intl.DisplayNames([navigator.language], { type: "language" }).of(language) ?? language;
  } catch {
    return language;
  }
}

function workerLanguage(language: string): string {
  const supported = new Set(["en", "es", "fr", "de", "pt", "it", "ru", "ja", "ko", "ar", "hi"]);
  if (language.toLowerCase().startsWith("zh")) return "zh-Hans";
  const base = language.split("-")[0].toLowerCase();
  return supported.has(base) ? base : "auto";
}

export default function VoiceChat() {
  const { getToken } = useAuth();
  const { data: engrams, isLoading: engramsLoading, isError: engramsError } = useListEngrams();
  const { data: conversations, isLoading: conversationsLoading, isError: conversationsError } = useListOpenaiConversations();
  const createConversation = useCreateOpenaiConversation();
  const queryClient = useQueryClient();
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const authFetch = useCallback(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const token = await getTokenRef.current();
    const headers = new Headers(init?.headers);
    if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers, credentials: "include" });
  }, []);
  const [selectedEngram, setSelectedEngram] = useState<number | null>(null);
  const [selectedConversationId, setSelectedConversationId] = useState("");
  const [loadingConversation, setLoadingConversation] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [active, setActive] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [interim, setInterim] = useState("");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [capabilities, setCapabilities] = useState<LocalSpeechCapabilities | null>(null);
  const [capabilityLoading, setCapabilityLoading] = useState(true);
  const [capabilityError, setCapabilityError] = useState("");
  const [microphoneConsent, setMicrophoneConsent] = useState(false);
  const [captureSeconds, setCaptureSeconds] = useState(0);
  const [speechLanguage, setSpeechLanguage] = useState(() => navigator.language || "en-US");
  const [hostStatus, setHostStatus] = useState<HostVoiceStatus | null>(null);
  const [hostLoading, setHostLoading] = useState(true);
  const [speaking, setSpeaking] = useState(false);
  const [speechNote, setSpeechNote] = useState("");
  const requestAbortRef = useRef<AbortController | null>(null);
  const captureAbortRef = useRef<AbortController | null>(null);
  const activeRef = useRef(false);
  const busyRef = useRef(false);
  const conversationRef = useRef<number | null>(null);
  const conversationEngramRef = useRef<number | null>(null);
  const hostStatusRef = useRef<HostVoiceStatus | null>(null);
  const speechAbortRef = useRef<AbortController | null>(null);
  const activeSpeechJobRef = useRef<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const turnsRef = useRef<Turn[]>([]);
  const sessionEpochRef = useRef(0);
  const autoListenRef = useRef(false);
  const captureRef = useRef<() => void>(() => undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptionAvailable = capabilities?.localOnly === true &&
    capabilities.noExternalFallback === true &&
    capabilities.transcription?.available === true;
  const hostReadyForSelected = hostStatus?.speechReady === true &&
    hostStatus.localOnly === true &&
    hostStatus.engramId != null &&
    selectedEngram === hostStatus.engramId;
  const canUseLocalMicrophone = transcriptionAvailable && (selectedEngram === null || hostReadyForSelected);

  const applyHostStatus = useCallback((next: HostVoiceStatus | null) => {
    hostStatusRef.current = next;
    setHostStatus(next);
  }, []);

  const updateTurns = useCallback((next: Turn[] | ((previous: Turn[]) => Turn[])) => {
    setTurns((previous) => {
      const value = typeof next === "function" ? next(previous) : next;
      turnsRef.current = value;
      return value;
    });
  }, []);

  const speakReply = useCallback(async (conversationId: number, messageId: number, epoch: number) => {
    const controller = new AbortController();
    speechAbortRef.current?.abort();
    speechAbortRef.current = controller;
    activeSpeechJobRef.current = null;
    setSpeaking(true);
    setSpeechNote("");
    let jobId: string | null = null;
    try {
      const createdResponse = await authFetch(`${BASE}/api/voice-call/host/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ conversationId, messageId }),
        signal: controller.signal,
      });
      const created = await createdResponse.json().catch(() => null) as {
        jobId?: unknown;
        error?: unknown;
        truncated?: unknown;
      } | null;
      if (!createdResponse.ok || !created || typeof created.jobId !== "string") {
        throw new Error(typeof created?.error === "string"
          ? created.error
          : `Local spoken reply is unavailable (HTTP ${createdResponse.status}).`);
      }
      jobId = created.jobId;
      activeSpeechJobRef.current = jobId;
      if (created.truncated === true) setSpeechNote("Long reply: only the first part is spoken.");
      let job: HostVoiceJob | null = null;
      const deadline = Date.now() + HOST_POLL_TIMEOUT_MS;
      while (true) {
        const pollResponse = await authFetch(`${BASE}/api/voice-call/host/jobs/${jobId}`, {
          headers: { Accept: "application/json" },
          cache: "no-store",
          signal: controller.signal,
        });
        const payload = await pollResponse.json().catch(() => null) as (HostVoiceJob & { error?: unknown }) | null;
        if (!pollResponse.ok || !payload || typeof payload.status !== "string") {
          throw new Error(typeof payload?.error === "string"
            ? payload.error
            : `Spoken reply status could not be read (HTTP ${pollResponse.status}).`);
        }
        job = payload;
        if (job.status === "completed") break;
        if (job.status === "failed" || job.status === "canceled") {
          throw new Error(typeof job.error === "string" && job.error
            ? job.error
            : job.status === "canceled"
              ? "Local spoken reply was canceled."
              : "The local voice render failed.");
        }
        if (Date.now() > deadline) throw new Error("The local voice render timed out before completion.");
        await abortableSleep(HOST_POLL_MS, controller.signal);
      }
      const segments = Array.isArray(job.segments) ? job.segments : [];
      if (!segments.length) throw new Error("The local voice job returned no audio segments.");
      for (const segment of segments) {
        if (controller.signal.aborted || !activeRef.current || epoch !== sessionEpochRef.current) return;
        const audioResponse = await authFetch(`${BASE}${segment.audioUrl}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!audioResponse.ok) {
          throw new Error(`Local spoken audio could not be loaded (HTTP ${audioResponse.status}).`);
        }
        const buffer = await audioResponse.arrayBuffer();
        const hash = await sha256Hex(buffer);
        if (hash !== segment.audioSha256) {
          throw new Error("Local spoken audio failed its checksum check and was not played.");
        }
        await playVerifiedWav(buffer, controller.signal, (audio) => { audioRef.current = audio; });
      }
      activeSpeechJobRef.current = null;
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (!(cause instanceof DOMException && cause.name === "AbortError")) throw cause;
    } finally {
      if (speechAbortRef.current === controller) speechAbortRef.current = null;
      if (jobId && activeSpeechJobRef.current === jobId) {
        activeSpeechJobRef.current = null;
        if (controller.signal.aborted) {
          void authFetch(`${BASE}/api/voice-call/host/jobs/${jobId}/cancel`, { method: "POST" }).catch(() => undefined);
        }
      }
      setSpeaking(false);
    }
  }, [authFetch]);
  const speakRef = useRef(speakReply);
  speakRef.current = speakReply;

  const stopSpeaking = useCallback(() => {
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    const audio = audioRef.current;
    audioRef.current = null;
    if (audio) {
      try { audio.pause(); } catch { /* Already stopped. */ }
    }
    const jobId = activeSpeechJobRef.current;
    activeSpeechJobRef.current = null;
    if (jobId) {
      void authFetch(`${BASE}/api/voice-call/host/jobs/${jobId}/cancel`, { method: "POST" }).catch(() => undefined);
    }
    setSpeaking(false);
  }, [authFetch]);

  const sendMessage = useCallback(async (content: string, expectedEpoch = sessionEpochRef.current) => {
    const text = content.trim();
    const id = conversationRef.current;
    if (!text || !id || !activeRef.current || expectedEpoch !== sessionEpochRef.current || busyRef.current) return;
    busyRef.current = true;
    setWaiting(true);
    setInterim("");
    const assistantIndex = turnsRef.current.length + 1;
    updateTurns((previous) => [...previous, { role: "user", content: text }, { role: "assistant", content: "" }]);
    let accumulated = "";
    let interrupted = false;
    const controller = new AbortController();
    requestAbortRef.current = controller;
    try {
      const response = await authFetch(`${BASE}/api/openai/conversations/${id}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text, language: resolveReplyLanguage() }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error(`ENGRAM could not respond (HTTP ${response.status}).`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamError = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!activeRef.current || expectedEpoch !== sessionEpochRef.current) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const raw = line.slice(6).trim();
          if (!raw) continue;
          try {
            const payload = JSON.parse(raw);
            if (payload.error) { streamError = String(payload.error); break; }
            if (payload.content) {
              accumulated += payload.content;
              if (!activeRef.current || expectedEpoch !== sessionEpochRef.current) continue;
              updateTurns((previous) => {
                const next = [...previous];
                if (next[assistantIndex]) next[assistantIndex] = { role: "assistant", content: accumulated };
                return next;
              });
            }
            if (payload.done) break;
          } catch {
            // Ignore malformed event frames, as the established chat stream does.
          }
        }
        if (streamError) break;
      }
      if (streamError) throw new Error(streamError);
    } catch (cause) {
      if (cause instanceof Error && cause.name === "AbortError") interrupted = true;
      if (activeRef.current && expectedEpoch === sessionEpochRef.current &&
          (!(cause instanceof Error) || cause.name !== "AbortError")) {
        setError(cause instanceof Error ? cause.message : "The message could not be sent.");
      }
      if (!accumulated && activeRef.current && expectedEpoch === sessionEpochRef.current) {
        updateTurns((previous) => previous.filter((_, index) => index !== assistantIndex));
      }
    } finally {
      requestAbortRef.current = null;
      busyRef.current = false;
      setWaiting(false);
    }
    if (!interrupted && accumulated && activeRef.current && expectedEpoch === sessionEpochRef.current) {
      const status = hostStatusRef.current;
      if (status?.speechReady === true && status.localOnly === true && status.engramId != null &&
          conversationEngramRef.current === status.engramId) {
        try {
          // Resolve the saved assistant message server-side for the host bridge;
          // the browser never supplies profile or ENGRAM claims.
          const transcriptResponse = await authFetch(`${BASE}/api/openai/conversations/${id}`, {
            headers: { Accept: "application/json" },
            cache: "no-store",
          });
          const transcript = await transcriptResponse.json().catch(() => null) as {
            messages?: Array<{ id?: unknown; role?: unknown; content?: unknown }>;
          } | null;
          if (!transcriptResponse.ok || !transcript || !Array.isArray(transcript.messages)) {
            throw new Error("The completed reply could not be read for local spoken playback.");
          }
          const reply = [...transcript.messages].reverse().find((message) =>
            message.role === "assistant" &&
            message.content === accumulated &&
            typeof message.id === "number" && Number.isSafeInteger(message.id));
          if (reply && typeof reply.id === "number" && activeRef.current && expectedEpoch === sessionEpochRef.current) {
            await speakRef.current(id, reply.id, expectedEpoch);
          }
        } catch (cause) {
          if (activeRef.current && expectedEpoch === sessionEpochRef.current) {
            setError(cause instanceof Error ? cause.message : "Local spoken reply failed.");
          }
        }
      }
    }
    if (activeRef.current && expectedEpoch === sessionEpochRef.current && autoListenRef.current) {
      window.setTimeout(() => {
        if (activeRef.current && expectedEpoch === sessionEpochRef.current && autoListenRef.current) {
          captureRef.current();
        }
      }, 200);
    }
  }, [authFetch, updateTurns]);

  const sendRef = useRef(sendMessage);
  sendRef.current = sendMessage;

  const runLocalCapture = useCallback(async () => {
    if (!activeRef.current || busyRef.current || !microphoneConsent || !canUseLocalMicrophone ||
        captureAbortRef.current) return;
    const epoch = sessionEpochRef.current;
    const controller = new AbortController();
    captureAbortRef.current = controller;
    setError("");
    setListening(true);
    setTranscribing(false);
    setCaptureSeconds(0);
    setInterim("Recording locally · up to 30 seconds");
    try {
      const wav = await captureLocalUtterance(controller.signal, setCaptureSeconds);
      if (!activeRef.current || epoch !== sessionEpochRef.current || controller.signal.aborted) return;
      setListening(false);
      setTranscribing(true);
      setInterim("Transcribing on the built-in local voice engine…");
      const response = await fetch(`${BASE}/api/voice-profile-worker/transcribe`, {
        method: "POST",
        headers: {
          "Content-Type": "audio/wav",
          "X-Transcription-Language": workerLanguage(speechLanguage),
        },
        body: wav,
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error ?? `Local transcription is unavailable (HTTP ${response.status}).`);
      }
      const result = await response.json() as { text?: unknown; source?: unknown };
      if (result.source !== "local" || typeof result.text !== "string") {
        throw new Error("The local voice engine returned an invalid transcription response.");
      }
      if (!activeRef.current || epoch !== sessionEpochRef.current || controller.signal.aborted) return;
      setInterim("");
      if (!result.text.trim()) {
        throw new Error("The local voice engine returned no speech. Try a shorter, clearer utterance.");
      }
      await sendRef.current(result.text, epoch);
    } catch (cause) {
      if (activeRef.current && epoch === sessionEpochRef.current &&
          (!(cause instanceof Error) || cause.name !== "AbortError")) {
        autoListenRef.current = false;
        setError(cause instanceof Error ? cause.message : "Local microphone processing failed.");
        setInterim("");
      }
    } finally {
      if (captureAbortRef.current === controller) captureAbortRef.current = null;
      if (epoch === sessionEpochRef.current) {
        setListening(false);
        setTranscribing(false);
        setCaptureSeconds(0);
        if (!busyRef.current) setInterim("");
      }
    }
  }, [canUseLocalMicrophone, microphoneConsent, speechLanguage]);
  captureRef.current = () => { void runLocalCapture(); };

  const startLocalListening = () => {
    if (!activeRef.current || !microphoneConsent || !canUseLocalMicrophone) return;
    autoListenRef.current = true;
    stopSpeaking();
    captureRef.current();
  };

  const stopLocalListening = () => {
    autoListenRef.current = false;
    captureAbortRef.current?.abort();
    captureAbortRef.current = null;
    setListening(false);
    setTranscribing(false);
    setInterim("");
    setCaptureSeconds(0);
  };

  useEffect(() => {
    const controller = new AbortController();
    setCapabilityLoading(true);
    setCapabilityError("");
    fetch(`${BASE}/api/voice-call/capabilities`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json().catch(() => null);
        if (!response.ok || !payload || typeof payload !== "object") {
          throw new Error(`Local speech readiness could not be checked (HTTP ${response.status}).`);
        }
        const received = payload as LocalSpeechCapabilities;
        if (received.protocolVersion !== "1.0.0" || received.localOnly !== true ||
            received.noExternalFallback !== true) {
          throw new Error("The built-in voice engine did not confirm the required offline protocol.");
        }
        setCapabilities(received);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setCapabilities(null);
        setCapabilityError(cause instanceof Error ? cause.message : "Local speech readiness could not be checked.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setCapabilityLoading(false);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setHostLoading(true);
    authFetch(`${BASE}/api/voice-call/host/status`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json().catch(() => null) as HostVoiceStatus | null;
        if (!response.ok || !payload || typeof payload !== "object") {
          throw new Error(`Host voice status failed (HTTP ${response.status}).`);
        }
        if (payload.speechReady === true && payload.localOnly === true &&
            typeof payload.engramId === "number" && payload.reason) {
          applyHostStatus(payload);
        } else {
          applyHostStatus({ ...payload, speechReady: false });
        }
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        applyHostStatus({
          speechReady: false,
          localOnly: true,
          engramId: null,
          reason: "The authenticated local voice bridge is unavailable.",
        });
      })
      .finally(() => {
        if (!controller.signal.aborted) setHostLoading(false);
      });
    return () => controller.abort();
  }, [applyHostStatus, authFetch]);

  const beginCall = async () => {
    if (activeRef.current || createConversation.isPending) return;
    setError("");
    try {
      const created = await createConversation.mutateAsync({
        data: { title: `Voice conversation · ${new Date().toLocaleString()}`, mode: "companion", engramId: selectedEngram ?? undefined },
      });
      queryClient.invalidateQueries({ queryKey: getListOpenaiConversationsQueryKey() });
      conversationRef.current = created.id;
      conversationEngramRef.current = selectedEngram;
      setSelectedConversationId(String(created.id));
      updateTurns([]);
      setSpeechNote("");
      sessionEpochRef.current += 1;
      autoListenRef.current = false;
      activeRef.current = true;
      setActive(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create an ENGRAM conversation.");
    }
  };

  const resumeConversation = async () => {
    const id = Number(selectedConversationId);
    if (!Number.isInteger(id) || id <= 0 || activeRef.current || loadingConversation) return;
    setError("");
    setLoadingConversation(true);
    try {
      const response = await authFetch(`${BASE}/api/openai/conversations/${id}`);
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.error ?? `Could not load this conversation (HTTP ${response.status}).`);
      }
      const conversation = await response.json();
      if (!Array.isArray(conversation.messages)) {
        throw new Error("This conversation did not return a transcript.");
      }
      const restoredTurns = conversation.messages
        .filter((message: { role?: unknown; content?: unknown }): message is { role: "user" | "assistant"; content: string } =>
          (message.role === "user" || message.role === "assistant") && typeof message.content === "string")
        .map((message: { role: "user" | "assistant"; content: string }) => ({
          role: message.role,
          content: message.content,
        }));

      conversationRef.current = conversation.id;
      conversationEngramRef.current = conversation.engramId ?? null;
      setSelectedConversationId(String(conversation.id));
      setSelectedEngram(conversation.engramId ?? null);
      updateTurns(restoredTurns);
      setDraft("");
      setSpeechNote("");
      sessionEpochRef.current += 1;
      autoListenRef.current = false;
      activeRef.current = true;
      setActive(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not reopen this conversation.");
    } finally {
      setLoadingConversation(false);
    }
  };

  const endCall = useCallback(() => {
    sessionEpochRef.current += 1;
    activeRef.current = false;
    autoListenRef.current = false;
    conversationEngramRef.current = null;
    setActive(false);
    setListening(false);
    setTranscribing(false);
    setInterim("");
    setCaptureSeconds(0);
    setSpeechNote("");
    captureAbortRef.current?.abort();
    captureAbortRef.current = null;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    stopSpeaking();
  }, [stopSpeaking]);

  const interrupt = () => {
    autoListenRef.current = false;
    captureAbortRef.current?.abort();
    captureAbortRef.current = null;
    requestAbortRef.current?.abort();
    stopSpeaking();
    setListening(false);
    setTranscribing(false);
    setWaiting(false);
    setInterim("");
  };

  useEffect(() => {
    return () => {
      sessionEpochRef.current += 1;
      activeRef.current = false;
      autoListenRef.current = false;
      captureAbortRef.current?.abort();
      captureAbortRef.current = null;
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
      speechAbortRef.current?.abort();
      speechAbortRef.current = null;
      const audio = audioRef.current;
      audioRef.current = null;
      if (audio) {
        try { audio.pause(); } catch { /* Already stopped. */ }
      }
    };
  }, []);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [turns, interim]);

  const submitText = (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (!draft.trim()) return;
    setError("");
    const text = draft;
    setDraft("");
    stopLocalListening();
    if (!conversationRef.current) {
      setDraft(text);
      setError("Start a voice session before sending a message.");
      return;
    }
    void sendMessage(text);
  };

  const activePersona = selectedEngram === null ? null : (engrams ?? []).find((engram) => engram.id === selectedEngram);
  const boundPersonaName = (engrams ?? []).find((engram) => engram.id === hostStatus?.engramId)?.name ?? "Rebecca";
  const savedVoiceConversations = (conversations ?? []).filter((conversation) =>
    conversation.title.startsWith("Voice conversation ·"));
  const languageOptions = Array.from(new Set([
    speechLanguage,
    ...COMMON_SPEECH_LANGUAGES,
  ])).sort((a, b) => {
    if (a === speechLanguage) return -1;
    if (b === speechLanguage) return 1;
    return languageLabel(a).localeCompare(languageLabel(b));
  });

  return (
    <main className="mx-auto flex min-h-full w-full max-w-7xl flex-col gap-5 pb-8" data-testid="page-voice-chat">
      <header className="flex flex-col justify-between gap-4 border-b border-primary/15 pb-5 sm:flex-row sm:items-end">
        <div>
          <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.24em] text-primary/70">
            <Radio className="h-4 w-4" /> ENGRAM / live channel
          </div>
          <h1 className="text-3xl font-semibold tracking-[0.1em] md:text-4xl">Voice Chat</h1>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground">Capture a bounded utterance for local transcription, then continue in the existing ENGRAM conversation. Spoken replies use the built-in local voice engine when the signed-in account's binding and local voice profile are verified.</p>
        </div>
        <div className="flex items-center gap-2 self-start border border-primary/20 bg-primary/[0.04] px-3 py-2 font-mono text-[10px] uppercase tracking-wider text-primary/80 sm:self-auto">
          <span className={`h-2 w-2 rounded-full ${active ? "animate-pulse bg-primary" : "bg-muted-foreground/40"}`} />
          {active ? "Channel open" : "Channel idle"}
        </div>
      </header>

      <section className="grid flex-1 gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="flex min-h-[560px] flex-col overflow-hidden border border-border/70 bg-card/35">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-4 py-3 md:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center border border-primary/35 bg-primary/[0.08] text-primary">
                <AudioLines className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-muted-foreground">Current channel</p>
                <h2 className="truncate font-display text-base uppercase tracking-widest">{activePersona?.name ?? "PYRI"}</h2>
              </div>
            </div>
            <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-wider text-muted-foreground" role="status" aria-live="polite" data-testid="status-voice">
              <span className={`h-1.5 w-1.5 rounded-full ${listening ? "bg-primary animate-pulse" : transcribing || waiting ? "bg-amber-300" : "bg-muted-foreground/40"}`} />
              {listening ? "Recording locally" : transcribing ? "Local transcription" : speaking ? "Speaking locally" : waiting ? "Thinking" : active ? "Connected" : "Ready"}
            </div>
          </div>

          <div ref={scrollRef} className="flex-1 space-y-5 overflow-y-auto px-4 py-5 md:px-8 md:py-7" aria-live="polite" aria-label="Conversation transcript" data-testid="transcript">
            {!turns.length && !interim ? (
              <div className="flex min-h-[280px] flex-col items-center justify-center text-center">
                <div className="relative mb-6 flex h-24 w-24 items-center justify-center rounded-full border border-primary/25 bg-primary/[0.035]">
                  <span className="absolute inset-2 rounded-full border border-primary/10" />
                  <AudioLines className={`h-9 w-9 text-primary/80 ${listening ? "animate-pulse" : ""}`} />
                </div>
                <p className="font-mono text-xs uppercase tracking-[0.22em] text-foreground/75">{active ? "Your channel is open" : "Your next conversation starts here"}</p>
                <p className="mt-2 max-w-sm text-xs leading-relaxed text-muted-foreground">{active ? "Start local listening when you are ready. Completed utterances appear here after local transcription." : "Choose who to speak with, then open a channel. A new ENGRAM conversation will be saved automatically."}</p>
              </div>
            ) : (
              <>
                {turns.map((turn, index) => (
                  <article key={`${index}-${turn.role}`} className={`flex ${turn.role === "user" ? "justify-end" : "justify-start"}`} data-testid={`message-${turn.role}-${index}`}>
                    <div className={`max-w-[90%] md:max-w-[78%] ${turn.role === "user" ? "text-right" : ""}`}>
                      <p className={`mb-1 font-mono text-[9px] uppercase tracking-[0.18em] ${turn.role === "user" ? "text-muted-foreground" : "text-primary/75"}`}>{turn.role === "user" ? "You" : activePersona?.name ?? "PYRI"}</p>
                      <div className={`whitespace-pre-wrap border px-4 py-3 text-sm leading-relaxed ${turn.role === "user" ? "border-primary/25 bg-primary/[0.07]" : "border-border/60 bg-background/50"}`}>
                        {turn.content || (waiting ? <span className="inline-flex items-center gap-2 text-muted-foreground"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />Forming a response</span> : null)}
                      </div>
                    </div>
                  </article>
                ))}
                {interim && <p className="ml-auto max-w-[85%] border border-dashed border-primary/25 bg-primary/[0.03] px-4 py-3 text-right text-sm italic text-muted-foreground" role="status" data-testid="status-capture">{interim}{listening && <span className="ml-2 font-mono text-[9px] uppercase tracking-widest text-primary/50">{captureSeconds.toFixed(1)}s / {MAX_UTTERANCE_SECONDS}s</span>}</p>}
              </>
            )}
          </div>

          <div className="border-t border-border/60 bg-background/30 p-4 md:px-6">
            {error && <div className="mb-3 flex items-start gap-2 border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-foreground/85" role="alert" data-testid="status-voice-error"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" /><span>{error}</span></div>}
            <form className="flex gap-2" onSubmit={submitText}>
              <label htmlFor="voice-fallback-input" className="sr-only">Type a message for ENGRAM</label>
              <input id="voice-fallback-input" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={transcriptionAvailable ? "Or type a message…" : "Local microphone unavailable — type a message…"} disabled={!active || waiting || listening || transcribing} data-testid="input-voice-message" className="min-w-0 flex-1 border border-border/70 bg-background/70 px-4 py-3 text-sm outline-none placeholder:text-muted-foreground/60 focus:border-primary focus:ring-1 focus:ring-primary disabled:opacity-50" />
              <button type="submit" aria-label="Send message" disabled={!draft.trim() || !active || waiting || listening || transcribing} data-testid="button-message-send" className="flex w-12 shrink-0 items-center justify-center border border-primary/35 text-primary transition-colors hover:bg-primary/10 disabled:cursor-not-allowed disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"><Send className="h-4 w-4" /></button>
            </form>
            <p className="mt-2 font-mono text-[9px] leading-relaxed text-muted-foreground/65">Microphone audio is sent only to the same-origin built-in local voice engine for transcription. ENGRAM receives the resulting text, not the microphone audio. There is no browser or cloud speech fallback.</p>
          </div>
        </div>

        <aside className="flex flex-col gap-4">
          <section className="border border-border/70 bg-card/30 p-4 md:p-5">
            <div className="mb-4">
              <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-primary/70">01 / Choose a persona</p>
              <h2 className="mt-1 font-display text-lg uppercase tracking-widest">Talk to</h2>
            </div>
            <div className="space-y-2">
              <button type="button" onClick={() => setSelectedEngram(null)} disabled={active} aria-pressed={selectedEngram === null} data-testid="button-persona-pyri" className={`flex w-full items-center gap-3 border px-3 py-3 text-left transition-colors disabled:opacity-55 ${selectedEngram === null ? "border-primary/45 bg-primary/[0.08] text-primary" : "border-border/60 text-foreground/75 hover:border-primary/30"}`}>
                <span className="flex h-8 w-8 items-center justify-center border border-current/25 font-display text-lg">◈</span><span><span className="block font-display text-sm uppercase tracking-widest">PYRI</span><span className="block font-mono text-[9px] text-muted-foreground">Companion mode</span></span>
                {selectedEngram === null && <Check className="ml-auto h-4 w-4" />}
              </button>
              {engramsLoading ? <div className="space-y-2" aria-label="Loading ENGRAM personas">{[1, 2].map((item) => <div key={item} className="h-14 animate-pulse border border-border/40 bg-primary/[0.03]" />)}</div> : engramsError ? <p className="border border-destructive/25 p-3 text-xs text-muted-foreground" role="alert">ENGRAM personas could not be loaded. You can still speak with PYRI.</p> : (engrams ?? []).map((engram) => (
                <button key={engram.id} type="button" onClick={() => setSelectedEngram(engram.id)} disabled={active} aria-pressed={selectedEngram === engram.id} data-testid={`button-persona-${engram.id}`} className={`flex w-full items-center gap-3 border px-3 py-3 text-left transition-colors disabled:opacity-55 ${selectedEngram === engram.id ? "border-primary/45 bg-primary/[0.08] text-primary" : "border-border/60 text-foreground/75 hover:border-primary/30"}`}>
                  <span className="flex h-8 w-8 items-center justify-center border border-current/25 font-display text-lg">{engram.symbol || "◇"}</span><span className="min-w-0 flex-1"><span className="block truncate font-display text-sm uppercase tracking-widest">{engram.name}</span><span className="block truncate font-mono text-[9px] text-muted-foreground">ENGRAM persona</span></span>
                  {hostStatus?.speechReady === true && hostStatus.engramId === engram.id && (
                    <span className="shrink-0 border border-primary/30 px-1.5 py-0.5 font-mono text-[8px] uppercase tracking-wider text-primary/80" data-testid={`badge-voice-ready-${engram.id}`}>Voice ready</span>
                  )}
                  {selectedEngram === engram.id && <Check className="h-4 w-4" />}
                </button>
              ))}
              {!engramsLoading && !engramsError && !(engrams ?? []).length && <p className="px-2 py-3 text-xs leading-relaxed text-muted-foreground">No ENGRAM personas are available yet. PYRI is ready to talk.</p>}
            </div>
          </section>

          <section className="border border-border/70 bg-card/30 p-4 md:p-5">
            <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-primary/70">02 / Session control</p>
            <div className="mt-4 space-y-2">
              <label htmlFor="saved-voice-conversation" className="block font-mono text-[9px] uppercase tracking-[0.16em] text-muted-foreground">Reopen a saved conversation</label>
              <select
                id="saved-voice-conversation"
                value={selectedConversationId}
                onChange={(event) => setSelectedConversationId(event.target.value)}
                disabled={active || loadingConversation || conversationsLoading || conversationsError || savedVoiceConversations.length === 0}
                data-testid="select-saved-voice-conversation"
                className="min-h-11 w-full border border-border/70 bg-background px-3 text-xs text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary disabled:opacity-50"
              >
                <option value="">
                  {conversationsLoading ? "Loading saved conversations…" : "Choose a saved conversation"}
                </option>
                {savedVoiceConversations.map((conversation) => (
                  <option key={conversation.id} value={String(conversation.id)}>{conversation.title}</option>
                ))}
              </select>
              {conversationsError ? (
                <p className="text-[10px] leading-relaxed text-destructive" role="alert">Saved conversations could not be loaded.</p>
              ) : !conversationsLoading && savedVoiceConversations.length === 0 ? (
                <p className="text-[10px] leading-relaxed text-muted-foreground">No saved voice conversations yet.</p>
              ) : null}
              <button
                type="button"
                onClick={() => void resumeConversation()}
                disabled={!selectedConversationId || active || loadingConversation}
                data-testid="button-resume-voice-conversation"
                className="flex min-h-10 w-full items-center justify-center gap-2 border border-primary/35 px-3 font-mono text-[10px] uppercase tracking-wider text-primary transition-colors hover:bg-primary/[0.08] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {loadingConversation ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <Radio className="h-3.5 w-3.5" />}
                {loadingConversation ? "Restoring transcript" : "Resume saved conversation"}
              </button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-2">
              {!active ? (
                <button type="button" onClick={beginCall} disabled={createConversation.isPending} data-testid="button-call-start" className="col-span-2 flex min-h-12 items-center justify-center gap-2 border border-primary/55 bg-primary text-primary-foreground font-mono text-xs uppercase tracking-[0.14em] transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-55">
                  {createConversation.isPending ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Mic className="h-4 w-4" />}
                  {createConversation.isPending ? "Opening channel" : "Start conversation"}
                </button>
              ) : (
                <button type="button" onClick={endCall} data-testid="button-call-stop" className="col-span-2 flex min-h-12 items-center justify-center gap-2 border border-destructive/40 bg-destructive/[0.08] font-mono text-xs uppercase tracking-[0.14em] text-destructive hover:bg-destructive/[0.14]">
                  <MicOff className="h-4 w-4" /> End conversation
                </button>
              )}
              <button type="button" onClick={interrupt} disabled={!listening && !transcribing && !waiting && !speaking} data-testid="button-interrupt" className="flex min-h-10 items-center justify-center gap-2 border border-border/70 px-2 font-mono text-[9px] uppercase tracking-wider text-foreground/70 hover:border-primary/35 hover:text-primary disabled:cursor-not-allowed disabled:opacity-35"><VolumeX className="h-3.5 w-3.5" /> Cancel turn</button>
              <button
                type="button"
                onClick={listening || transcribing ? stopLocalListening : startLocalListening}
                disabled={!active || !canUseLocalMicrophone || !microphoneConsent || waiting || speaking || capabilityLoading}
                data-testid="button-listen-resume"
                className="flex min-h-10 items-center justify-center gap-2 border border-border/70 px-2 font-mono text-[9px] uppercase tracking-wider text-foreground/70 hover:border-primary/35 hover:text-primary disabled:cursor-not-allowed disabled:opacity-35"
              >
                {listening || transcribing ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                {listening || transcribing ? "Stop listening" : "Listen locally"}
              </button>
            </div>
            {!microphoneConsent && <p className="mt-3 flex items-start gap-2 text-[10px] leading-relaxed text-muted-foreground"><AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />Give consent below before the page opens the microphone.</p>}
          </section>

          <section className="border border-border/70 bg-card/30 p-4 md:p-5" aria-labelledby="speech-settings-heading">
            <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-primary/70">03 / Speech settings</p>
            <h2 id="speech-settings-heading" className="mt-1 font-display text-lg uppercase tracking-widest">Built-in voice</h2>
            <div className="mt-4 space-y-3">
              <div className="border border-border/60 bg-background/40 p-3 text-[10px] leading-relaxed" role="status" aria-live="polite" data-testid="status-local-speech">
                {capabilityLoading ? (
                  <span>Checking built-in voice readiness…</span>
                ) : capabilityError ? (
                  <span className="text-amber-200/90">{capabilityError} Open this page from the ENGRAM desktop app; a hosted preview cannot reach the local voice engine on your computer.</span>
                ) : !transcriptionAvailable ? (
                  <span className="text-amber-200/90">{capabilities?.transcription?.reason ?? "Local transcription is unavailable. Use a desktop build with the bundled speech runtime."}</span>
                ) : selectedEngram === null ? (
                  <span className="text-primary/90">Local transcription is ready for PYRI. Audio stays on this machine when this page is served by the ENGRAM desktop app.</span>
                ) : hostReadyForSelected ? (
                  <span className="text-primary/90">Local transcription and spoken replies are ready for {activePersona?.name ?? "this persona"}. Audio stays on this machine.</span>
                ) : (
                  <span className="text-amber-200/90">Microphone input is restricted to PYRI and this account’s approved Rebecca voice continuation. {hostStatus?.reason ?? "No authenticated voice binding is available."} No ENGRAM or seed target is inferred.</span>
                )}
              </div>
              <label className="flex items-start gap-2 border border-primary/20 bg-primary/[0.03] p-3 text-[10px] leading-relaxed text-muted-foreground">
                <input
                  type="checkbox"
                  checked={microphoneConsent}
                  onChange={(event) => setMicrophoneConsent(event.target.checked)}
                  disabled={listening || transcribing}
                  data-testid="checkbox-local-microphone-consent"
                  className="mt-0.5 accent-primary"
                />
                <span>I consent to microphone capture for bounded utterances (maximum 30 seconds) and local-only transcription. The transcript is sent to the selected ENGRAM conversation. No microphone audio is sent to cloud or browser speech services.</span>
              </label>
              <div>
                <label htmlFor="speech-language" className="mb-1.5 block font-mono text-[9px] uppercase tracking-[0.16em] text-muted-foreground">Transcription language</label>
                <select
                  id="speech-language"
                  value={speechLanguage}
                  onChange={(event) => setSpeechLanguage(event.target.value)}
                  data-testid="select-speech-language"
                  className="min-h-11 w-full border border-border/70 bg-background px-3 text-xs text-foreground outline-none focus:border-primary focus:ring-1 focus:ring-primary"
                >
                  {languageOptions.map((language) => (
                    <option key={language} value={language}>{languageLabel(language)} ({language})</option>
                  ))}
                </select>
                <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">The built-in local recognizer receives this language hint. Unsupported interface locales use automatic detection.</p>
              </div>
              <div
                className={`border-l-2 px-3 py-2 text-[10px] leading-relaxed ${hostStatus?.speechReady === true ? "border-primary/40 bg-primary/[0.04] text-primary/85" : "border-amber-300/40 bg-amber-300/[0.04] text-amber-100/75"}`}
                role="status"
                aria-live="polite"
                data-testid="status-local-render"
              >
                {hostLoading ? (
                  "Checking the authenticated local voice bridge…"
                ) : hostStatus?.speechReady === true && hostStatus.engramId != null ? (
                  <>Local spoken replies are ready for {boundPersonaName}. Replies from the approved Rebecca continuation use the verified local voice profile (revision {hostStatus.revision ?? 2}) rendered by the built-in voice engine. Human listening review remains pending; output is not automatically approved.</>
                ) : (
                  <>Local spoken replies are unavailable. {hostStatus?.reason ?? "No authenticated voice binding was found."} Text replies remain available. No profile ID or ENGRAM ID is guessed, and there is no browser or cloud speech fallback.</>
                )}
              </div>
              {speechNote && (
                <p className="text-[10px] leading-relaxed text-amber-200/90" role="status" data-testid="status-speech-note">{speechNote}</p>
              )}
            </div>
          </section>

          <div className="border-l-2 border-primary/40 bg-primary/[0.035] px-4 py-3 text-[11px] leading-relaxed text-muted-foreground">
            <p className="mb-1 font-mono text-[9px] uppercase tracking-[0.16em] text-primary/70">Speech handling</p>
            Microphone audio and spoken replies stay on this machine through ENGRAM's built-in voice engine. Spoken replies require the signed-in account’s approved Rebecca voice binding and the bundled local voice runtime. No browser or cloud speech fallback is used.
          </div>
        </aside>
      </section>
    </main>
  );
}
