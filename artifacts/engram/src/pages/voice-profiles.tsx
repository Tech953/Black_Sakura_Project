import { useEffect, useState } from "react";
import { AudioLines, FileUp, Link2, Unlink, AlertTriangle, RefreshCw, X } from "lucide-react";
import VoiceProfileSourceLibrary from "../components/voice-profile-source-library";

type Binding = {
  profileId: string;
  libraryId: string;
  schemaVersion: string;
  selectedReferenceStyle: string | null;
  renderPreferences: { rate?: number; seed?: number; steps?: 16 | 32 } | null;
  profileSnapshot: Record<string, unknown>;
  boundAt: string;
  lastRender?: {
    generationId: string;
    audioSha256: string;
    renderedAt: string;
    status: string;
    automaticallyApproved: false;
  };
};
type EngramRow = { id: number; name: string; title: string; voiceBinding?: Binding | null };
type RenderResult = {
  generationId: string;
  status: string;
  durationSeconds: number | null;
  audioSha256: string;
  audioUrl: string;
  wordCheck: Record<string, unknown> | null;
  humanReview: Record<string, unknown>;
  generationAudit: Record<string, unknown> | null;
  automaticallyApproved: false;
};
type RenderJobReply = {
  jobId: number;
  engramId?: number;
  status: "pending" | "processing" | "completed" | "failed" | "canceled";
  error?: string | null;
  result: RenderResult | null;
};
type RenderHistoryItem = Omit<RenderResult, "audioUrl"> & {
  completedAt: string | null;
  audioUrl: string;
};
const EXAMPLE_PROFILE = {
  profileId: "voice_57373fea79f3473e",
  name: "Rebecca — Posthumous English Archive",
  text: "Non-canon archive simulation. Easy, choom. Big attitude, tiny patience. Now let's hear what you've got.",
  style: "concern",
  sourceAuditSha256: "975749ec79ecdf5a853e6274d6a9c09f0388adec8a56a1c638b4eeb318524cd5",
  separateStudio3AudioSha256: "808e760f4d0385596328fe77b3db0ec0c28e86e0687200f18067cb9c7066e776",
};

export default function VoiceProfiles() {
  const [engrams, setEngrams] = useState<EngramRow[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [profileId, setProfileId] = useState("");
  const [libraryId, setLibraryId] = useState("local-voice-profile-studio");
  const [schemaVersion, setSchemaVersion] = useState("1.0");
  const [style, setStyle] = useState("");
  const [snapshot, setSnapshot] = useState<Record<string, unknown>>({});
  const [worker, setWorker] = useState({ available: false, reason: "Checking local renderer…" });
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [renderText, setRenderText] = useState("");
  const [rendering, setRendering] = useState(false);
  const [renderJobStatus, setRenderJobStatus] = useState<RenderJobReply["status"] | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [renderResult, setRenderResult] = useState<RenderResult | null>(null);
  const [renderHistory, setRenderHistory] = useState<RenderHistoryItem[]>([]);
  const [historyAvailable, setHistoryAvailable] = useState<boolean | null>(null);
  const [activeJobId, setActiveJobId] = useState<number | null>(() => {
    const saved = Number(localStorage.getItem("engram.activeVoiceRenderJob"));
    return Number.isSafeInteger(saved) && saved > 0 ? saved : null;
  });

  useEffect(() => {
    if (activeJobId === null) return;
    setRendering(true);
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const response = await fetch(`/api/voice-profile-worker/jobs/${activeJobId}`);
        const job = await response.json() as RenderJobReply & { error?: string };
        if (response.status >= 400 && response.status < 500) {
          setMessage(job.error ?? "This saved render job is no longer available.");
          setRendering(false);
          setActiveJobId(null);
          localStorage.removeItem("engram.activeVoiceRenderJob");
          return;
        }
        if (!response.ok) throw new Error(job.error ?? "Could not read render job status.");
        if (cancelled) return;
        setRenderJobStatus(job.status);
        if (job.status === "completed" && job.result) {
          setRenderResult(job.result);
          await refresh();
          await refreshHistory(String(job.engramId ?? selectedId));
          setMessage("Audio checksum verified. Listen and review it; this render is not automatically approved.");
          setRendering(false);
          setActiveJobId(null);
          localStorage.removeItem("engram.activeVoiceRenderJob");
        } else if (job.status === "failed") {
          setMessage(job.error || "The local voice render failed.");
          setRendering(false);
          setActiveJobId(null);
          localStorage.removeItem("engram.activeVoiceRenderJob");
        } else if (job.status === "canceled") {
          setMessage("Queued voice render canceled before synthesis started.");
          setRendering(false);
          setActiveJobId(null);
          localStorage.removeItem("engram.activeVoiceRenderJob");
        } else {
          setMessage(job.status === "processing" ? "Rendering locally… You can keep using ENGRAM." : "Voice render queued…");
          timer = setTimeout(poll, 1500);
        }
      } catch {
        if (cancelled) return;
        // Temporary network failures do not cancel the durable server-side job.
        setMessage("Checking render status… The job will continue in the background.");
        timer = setTimeout(poll, 4000);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeJobId]);

  const checkWorker = async () => {
    setWorker({ available: false, reason: "Checking local renderer…" });
    try {
      const response = await fetch("/api/voice-profile-worker/status");
      const status = await response.json();
      setWorker({
        available: status.available === true,
        reason: String(status.reason ?? (status.available ? "Local renderer connected." : "Local renderer unavailable.")),
      });
    } catch {
      setWorker({ available: false, reason: "Local renderer status could not be read." });
    }
  };

  const refresh = async () => {
    const response = await fetch("/api/engrams");
    if (!response.ok) throw new Error(`Could not load ENGRAMs (${response.status}).`);
    const rows = await response.json() as EngramRow[];
    setEngrams(rows);
    if (!selectedId && rows.length) setSelectedId(String(rows[0].id));
  };
  const refreshHistory = async (engramId = selectedId) => {
    if (!engramId) {
      setRenderHistory([]);
      return;
    }
    try {
      const response = await fetch(`/api/voice-profile-worker/engrams/${engramId}/renders`);
      if (response.status === 403) {
        setHistoryAvailable(false);
        setRenderHistory([]);
        return;
      }
      if (!response.ok) throw new Error(`Could not load render history (${response.status}).`);
      setRenderHistory(await response.json() as RenderHistoryItem[]);
      setHistoryAvailable(true);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not load render history.");
    }
  };
  useEffect(() => {
    void refresh().catch((error) => setMessage(String(error)));
    void checkWorker();
  }, []);
  useEffect(() => {
    setRenderHistory([]);
    setHistoryAvailable(null);
    void refreshHistory(selectedId);
  }, [selectedId]);

  const selected = engrams.find((e) => String(e.id) === selectedId);
  const current = selected?.voiceBinding;
  const importJson = async (file?: File) => {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text()) as Record<string, unknown>;
      const profile = (data.profile ?? data.voice_profile ?? data) as Record<string, unknown>;
      const context = (data.engram_context ?? {}) as Record<string, unknown>;
      setProfileId(String(context.profile_id ?? profile.profile_id ?? profile.profileId ?? profile.id ?? ""));
      setLibraryId(String(context.library_id ?? profile.library_id ?? profile.libraryId ?? data.library_id ?? "local-voice-profile-studio"));
      setSchemaVersion(String(context.schema_version ?? profile.schema_version ?? profile.schemaVersion ?? data.schema_version ?? "1.0"));
      const generationAudit = data.generation_audit as Record<string, unknown> | undefined;
      const existingCheck = generationAudit?.word_check as Record<string, unknown> | undefined;
      setSnapshot({
        exampleSource: "user-supplied audited voice-profile JSON",
        profile: {
          id: profile.id,
          name: profile.name,
          character: profile.character,
          language: profile.language,
          notes: profile.notes,
        },
        engram_context: {
          name: context.name,
          character: context.character,
          language_hint: context.language_hint,
          policy: context.policy,
          sources: context.sources,
          voice_logs: context.voice_logs,
        },
        verification: data.verification,
        generationAudit: generationAudit ? {
          id: generationAudit.id,
          profile_id: generationAudit.profile_id,
          status: generationAudit.status,
          generation_performed: generationAudit.generation_performed,
          spoken_text: generationAudit.spoken_text,
          duration_seconds: generationAudit.duration_seconds,
          renderer: generationAudit.renderer,
          requested_style: generationAudit.requested_style,
          word_check: existingCheck,
          files: generationAudit.files,
        } : null,
      });
      setMessage(`Imported profile context from ${file.name}. No audio files or generation audits were uploaded.`);
    } catch {
      setMessage("That file is not valid profile JSON.");
    }
  };
  const loadExampleProfile = () => {
    setProfileId(EXAMPLE_PROFILE.profileId);
    setLibraryId("local-voice-profile-studio");
    setSchemaVersion("1.0.0");
    setStyle(EXAMPLE_PROFILE.style);
    setRenderText(EXAMPLE_PROFILE.text);
    setSnapshot({
      exampleOnly: true,
      profile: { name: EXAMPLE_PROFILE.name, language: "English" },
      framing: "Non-canon archive simulation. Not a canonical engram or performer identity.",
      humanListeningReview: "pending",
      sourceGenerationAudit: {
        audioSha256: EXAMPLE_PROFILE.sourceAuditSha256,
        status: "ready_for_listening_review",
        automatedWordCheckPassed: true,
      },
    });
    setMessage(`Example profile and test line loaded. Confirm this profile ID exists in the local Studio workspace before binding. Its source audit hash is ${EXAMPLE_PROFILE.sourceAuditSha256}; the separately supplied Studio 3.0 WAV has hash ${EXAMPLE_PROFILE.separateStudio3AudioSha256} and is not treated as the same render.`);
  };
  const save = async () => {
    if (!selectedId || !profileId.trim()) return setMessage("Select an ENGRAM and import or enter a profile ID.");
    setBusy(true);
    try {
      const response = await fetch(`/api/engrams/${selectedId}/voice-binding`, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profileId: profileId.trim(), libraryId: libraryId.trim(), schemaVersion: schemaVersion.trim(),
          selectedReferenceStyle: style.trim() || null, renderPreferences: null, profileSnapshot: snapshot,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "Binding could not be saved.");
      await refresh();
      setMessage("Voice profile bound. Its evidence is available to the dialogue prompt; no audio has been rendered.");
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  };
  const unbind = async () => {
    if (!selectedId) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/engrams/${selectedId}/voice-binding`, { method: "DELETE" });
      if (!response.ok) throw new Error("Could not remove the binding.");
      await refresh();
      setMessage("Voice profile unbound. Existing persona voice settings were not changed.");
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  };
  const render = async () => {
    if (!selectedId || !current || !renderText.trim()) return;
    setRendering(true);
    setMessage("");
    setRenderResult(null);
    try {
      const response = await fetch("/api/voice-profile-worker/render", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engramId: Number(selectedId), text: renderText }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "Local rendering could not be queued.");
      const jobId = Number(result.jobId);
      if (!Number.isSafeInteger(jobId) || jobId < 1) throw new Error("The local renderer returned an invalid job ID.");
      localStorage.setItem("engram.activeVoiceRenderJob", String(jobId));
      setActiveJobId(jobId);
      setRenderJobStatus("pending");
      setMessage("Voice render queued. You can keep using ENGRAM while it runs.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Local rendering failed.");
      setRendering(false);
    }
  };
  const cancelRender = async () => {
    if (activeJobId === null || canceling) return;
    setCanceling(true);
    try {
      const response = await fetch(`/api/voice-profile-worker/jobs/${activeJobId}/cancel`, { method: "POST" });
      const result = await response.json() as { status?: RenderJobReply["status"]; error?: string };
      if (response.ok && result.status === "canceled") {
        setRenderJobStatus("canceled");
        setRendering(false);
        setActiveJobId(null);
        localStorage.removeItem("engram.activeVoiceRenderJob");
        setMessage("Queued voice render canceled before synthesis started.");
      } else if (response.status === 409 && result.status === "processing") {
        setRenderJobStatus("processing");
        setMessage(result.error ?? "Synthesis has started; the render can no longer be canceled.");
      } else {
        throw new Error(result.error ?? "The queued voice render could not be canceled.");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The queued voice render could not be canceled.");
    } finally {
      setCanceling(false);
    }
  };
  const savedAudioUrl = current?.lastRender
    ? `/api/voice-profile-worker/generations/${current.lastRender.generationId}/audio?engramId=${selectedId}`
    : null;

  return <div className="h-full overflow-y-auto p-5 md:p-8 space-y-6">
    <div className="flex items-center gap-3">
      <AudioLines className="h-7 w-7 text-primary" />
      <div><p className="font-mono text-xs tracking-widest text-primary/70">ENGRAM / VOICE SYSTEM</p>
        <h1 className="font-display text-2xl font-bold uppercase tracking-wider">Voice Profile Bindings</h1></div>
    </div>
    <div className="border border-amber-500/40 bg-amber-500/5 p-4 flex gap-3 text-sm">
      <AlertTriangle className="h-5 w-5 shrink-0 text-amber-400" />
      <div><b className={worker.available ? "text-emerald-300" : "text-amber-300"}>{worker.available ? "Local renderer health check passed." : "Local rendering is unavailable."}</b>
        <p className="mt-1 text-muted-foreground">{worker.reason} Profile binding alone does not render audio. Generated lines remain non-canon archive simulations.</p></div>
    </div>
    <VoiceProfileSourceLibrary />
    <section className="max-w-3xl border border-border/40 bg-card/40 p-5 space-y-4">
      <label className="block text-xs font-mono uppercase text-muted-foreground">ENGRAM
        <select className="mt-2 block w-full bg-background border border-border/50 p-3 text-foreground" value={selectedId} onChange={(e) => setSelectedId(e.target.value)}>
          {engrams.length === 0 && <option value="">No ENGRAMs available</option>}
          {engrams.map((e) => <option key={e.id} value={e.id}>{e.name} — {e.title} (#{e.id})</option>)}
        </select>
      </label>
      {current && <div className="text-xs font-mono border border-primary/30 p-3">BOUND: {current.profileId} · {current.libraryId} · schema {current.schemaVersion}</div>}
      <label className="flex items-center gap-2 w-fit cursor-pointer border border-primary/40 px-4 py-2 text-sm hover:bg-primary/10">
        <FileUp className="h-4 w-4" /> Import audited profile JSON
        <input data-testid="engram-profile-import-file" className="sr-only" type="file" accept=".json,application/json" onChange={(e) => void importJson(e.target.files?.[0])} />
      </label>
      <button type="button" onClick={loadExampleProfile} className="ml-2 border border-border px-4 py-2 text-sm hover:bg-primary/10">Load audited example profile</button>
      <p className="text-xs text-muted-foreground">Profile notes, source metadata, and voice-log text are stored for dialogue context; audio stays local. This source app has no sign-in, so treat saved profile text as shared project data.</p>
      <div className="grid sm:grid-cols-2 gap-4">
        <label className="text-xs font-mono uppercase text-muted-foreground">Profile ID
          <input className="mt-2 block w-full bg-background border border-border/50 p-3 text-foreground normal-case" value={profileId} onChange={(e) => setProfileId(e.target.value)} />
        </label>
        <label className="text-xs font-mono uppercase text-muted-foreground">Library / workspace ID
          <input className="mt-2 block w-full bg-background border border-border/50 p-3 text-foreground normal-case" value={libraryId} onChange={(e) => setLibraryId(e.target.value)} />
        </label>
        <label className="text-xs font-mono uppercase text-muted-foreground">Schema version
          <input className="mt-2 block w-full bg-background border border-border/50 p-3 text-foreground normal-case" value={schemaVersion} onChange={(e) => setSchemaVersion(e.target.value)} />
        </label>
        <label className="text-xs font-mono uppercase text-muted-foreground">Reference style (optional)
          <input className="mt-2 block w-full bg-background border border-border/50 p-3 text-foreground normal-case" value={style} onChange={(e) => setStyle(e.target.value)} placeholder="e.g. conversational" />
        </label>
      </div>
      <div className="flex flex-wrap gap-3">
        <button disabled={busy || !engrams.length} onClick={() => void save()} className="flex items-center gap-2 bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50"><Link2 className="h-4 w-4" /> Bind profile</button>
        {current && <button disabled={busy} onClick={() => void unbind()} className="flex items-center gap-2 border border-border px-4 py-2 disabled:opacity-50"><Unlink className="h-4 w-4" /> Unbind</button>}
      </div>
      {current && <section className="border-t border-border/50 pt-4 space-y-3">
        <h2 className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Local voice render · English F5</h2>
        <p className="text-xs text-muted-foreground">The exact text below is queued for the packaged local worker. It is not sent to the hosted dialogue model. ENGRAM stays usable while rendering; each result remains pending human listening review.</p>
        <button type="button" onClick={() => void checkWorker()} className="inline-flex items-center gap-2 border border-border px-3 py-2 text-xs">
          <RefreshCw className="h-3.5 w-3.5" /> Recheck local runtime
        </button>
        <label className="block text-xs font-mono uppercase text-muted-foreground">Test line
          <textarea className="mt-2 block min-h-24 w-full resize-y bg-background border border-border/50 p-3 text-foreground normal-case" maxLength={800} value={renderText} onChange={(e) => setRenderText(e.target.value)} placeholder="Enter up to 800 characters to render locally." />
        </label>
        <button disabled={!worker.available || rendering || !renderText.trim()} onClick={() => void render()} className="bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50">
          {rendering ? "Rendering locally…" : "Generate local voice sample"}
        </button>
        {rendering && renderJobStatus === "pending" && activeJobId !== null && <button type="button" disabled={canceling} onClick={() => void cancelRender()} className="ml-2 inline-flex items-center gap-2 border border-border px-4 py-2 disabled:opacity-50">
          <X className="h-4 w-4" /> {canceling ? "Canceling…" : "Cancel queued render"}
        </button>}
        {!worker.available && <p className="text-xs text-amber-300">Rendering stays disabled until the loopback desktop app passes the worker health check.</p>}
        {(renderResult || savedAudioUrl) && <div className="space-y-2 border border-border/50 p-3">
          <audio controls preload="none" className="w-full" src={renderResult?.audioUrl ?? savedAudioUrl ?? undefined} />
          <p className="break-all text-xs font-mono text-muted-foreground">SHA-256: {renderResult?.audioSha256 ?? current?.lastRender?.audioSha256}</p>
          <p className="text-xs text-amber-300">Not approved. Assess likeness, naturalness, delivery, source purity, and archive framing by listening.</p>
          {renderResult?.generationAudit && <details className="text-xs">
            <summary className="cursor-pointer font-mono uppercase">Generation audit report</summary>
            <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all border border-border/50 p-3 text-[11px]">{JSON.stringify(renderResult.generationAudit, null, 2)}</pre>
          </details>}
        </div>}
        <section className="space-y-3 border-t border-border/50 pt-4">
          <div>
            <h3 className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Previous verified renders</h3>
            <p className="mt-1 text-xs text-muted-foreground">Audio is loaded from the local renderer and checked against its saved SHA-256 before playback.</p>
          </div>
          {historyAvailable === false && <p className="text-xs text-amber-300">Render history is available from the loopback desktop app.</p>}
          {historyAvailable !== false && renderHistory.length === 0 && <p className="text-xs text-muted-foreground">No completed renders are available for this ENGRAM yet.</p>}
          {renderHistory.map((item) => <div key={item.generationId} className="space-y-2 border border-border/50 p-3">
            <p className="text-xs font-mono text-muted-foreground">{item.completedAt ? new Date(item.completedAt).toLocaleString() : "Completion time unavailable"} · {item.generationId}</p>
            <audio controls preload="none" className="w-full" src={item.audioUrl} />
            <p className="break-all text-xs font-mono text-muted-foreground">SHA-256: {item.audioSha256}</p>
            <p className="text-xs text-amber-300">Not approved. Assess this generation independently; reviews must match its exact audio hash.</p>
            {item.generationAudit && <details className="text-xs">
              <summary className="cursor-pointer font-mono uppercase">Generation audit report</summary>
              <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all border border-border/50 p-3 text-[11px]">{JSON.stringify(item.generationAudit, null, 2)}</pre>
            </details>}
          </div>)}
        </section>
      </section>}
      {message && <p role="status" className="text-sm text-muted-foreground">{message}</p>}
    </section>
  </div>;
}
