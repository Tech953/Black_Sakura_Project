import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@clerk/react";
import { ShieldCheck } from "lucide-react";
import VoiceProfileSourceLibrary from "@/components/voice-profile-source-library";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type Task902Binding = {
  engramId: number;
  profile: { profileId: string; profileRevision: number; schemaVersion: string; sourceSha256: string } | null;
  importedAt: string | null;
  binding: {
    profileId: string;
    profileRevision: number;
    schemaVersion: string;
    sourceSha256: string;
    engramId: number;
    boundAt: string;
  } | null;
  speechReady: boolean;
  speechReadiness: string;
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

export default function VoiceProfiles() {
  const { getToken } = useAuth();
  const getTokenRef = useRef(getToken);
  getTokenRef.current = getToken;
  const authFetch = useCallback(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const token = await getTokenRef.current();
    const headers = new Headers(init?.headers);
    if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
    return fetch(input, { ...init, headers, credentials: "include" });
  }, []);
  const [binding, setBinding] = useState<Task902Binding | null>(null);
  const [bindingError, setBindingError] = useState("");
  const [hostStatus, setHostStatus] = useState<HostVoiceStatus | null>(null);
  const [hostError, setHostError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const loadBinding = authFetch(`${BASE}/api/engrams/580/voice-binding`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json().catch(() => null) as (Task902Binding & { error?: unknown }) | null;
        if (!response.ok || !payload) {
          throw new Error(typeof payload?.error === "string"
            ? payload.error
            : "No approved Task #902 voice binding is recorded for this account.");
        }
        setBinding(payload);
        setBindingError("");
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setBinding(null);
        setBindingError(cause instanceof Error ? cause.message : "The Task #902 binding state could not be read.");
      });
    const loadHost = authFetch(`${BASE}/api/voice-call/host/status`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json().catch(() => null) as (HostVoiceStatus & { error?: unknown }) | null;
        if (!response.ok || !payload) {
          throw new Error(typeof payload?.error === "string"
            ? payload.error
            : "The local voice bridge status could not be read.");
        }
        setHostStatus(payload);
        setHostError("");
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setHostStatus(null);
        setHostError(cause instanceof Error ? cause.message : "The local voice bridge status could not be read.");
      });
    void Promise.allSettled([loadBinding, loadHost]).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [authFetch]);

  const approved = binding?.binding != null;

  return (
    <main className="mx-auto flex min-h-full w-full max-w-5xl flex-col gap-5 pb-8" data-testid="page-voice-profiles">
      <header className="flex flex-col justify-between gap-3 border-b border-primary/15 pb-5 sm:flex-row sm:items-end">
        <div>
          <div className="mb-2 flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.24em] text-primary/70">
            <ShieldCheck className="h-4 w-4" /> ENGRAM / voice profile
          </div>
          <h1 className="text-3xl font-semibold tracking-[0.1em] md:text-4xl">Voice Profiles</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            The audited Rebecca voice profile is pinned to one exact source. Bindings stay owned by the authenticated host and cannot be created, changed, or rendered from this page.
          </p>
        </div>
      </header>

      <section className="grid gap-4 lg:grid-cols-2" aria-label="Authenticated voice status">
        <div className="border border-border/70 bg-card/30 p-5" data-testid="card-task902-binding">
          <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-primary/70">Authenticated account binding</p>
          <h2 className="mt-1 font-display text-lg uppercase tracking-widest">Rebecca continuation #580</h2>
          {loading ? (
            <p className="mt-3 text-xs text-muted-foreground">Checking the approved binding…</p>
          ) : bindingError ? (
            <p className="mt-3 text-xs leading-relaxed text-amber-200/90" role="status">{bindingError}</p>
          ) : approved && binding?.binding ? (
            <div className="mt-3 space-y-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground">
              <p className="text-primary/90">Approved binding recorded for this account.</p>
              <p className="break-all">Profile: {binding.binding.profileId} · revision {binding.binding.profileRevision} · schema {binding.binding.schemaVersion}</p>
              <p className="break-all">Source SHA-256: {binding.binding.sourceSha256}</p>
              <p>Bound at: {new Date(binding.binding.boundAt).toLocaleString()}</p>
            </div>
          ) : (
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              No approved binding is recorded for this account. Import the exact audited profile and confirm the binding only through the authenticated Task #902 host flow.
            </p>
          )}
        </div>

        <div className="border border-border/70 bg-card/30 p-5" data-testid="card-live-call-readiness">
          <p className="font-mono text-[9px] uppercase tracking-[0.2em] text-primary/70">Live-call speech</p>
          <h2 className="mt-1 font-display text-lg uppercase tracking-widest">Built-in voice readiness</h2>
          {loading ? (
            <p className="mt-3 text-xs text-muted-foreground">Checking the local voice bridge…</p>
          ) : hostError ? (
            <p className="mt-3 text-xs leading-relaxed text-amber-200/90" role="status">{hostError}</p>
          ) : hostStatus?.speechReady === true ? (
            <div className="mt-3 space-y-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground">
              <p className="text-primary/90">Spoken replies are ready for ENGRAM #{hostStatus.engramId}.</p>
              <p className="break-all">Profile: {hostStatus.profileId} · revision {hostStatus.revision}</p>
              <p>Human listening review remains pending. Output is not automatically approved.</p>
            </div>
          ) : (
            <p className="mt-3 text-xs leading-relaxed text-amber-200/90" role="status">
              Spoken replies are unavailable. {hostStatus?.reason ?? "The built-in voice runtime is not ready."} Text replies remain available.
            </p>
          )}
        </div>
      </section>

      <VoiceProfileSourceLibrary />

      <p className="border-l-2 border-primary/40 bg-primary/[0.035] px-4 py-3 text-[11px] leading-relaxed text-muted-foreground">
        Audio stays on the loopback desktop app. No cloud fallback or browser speech service is used. Staging the exact source or registering a local voice profile does not create a binding, does not render audio, and does not approve likeness.
      </p>
    </main>
  );
}
