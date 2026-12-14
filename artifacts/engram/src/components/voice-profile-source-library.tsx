import { useEffect, useState } from "react";
import { FileUp, RefreshCw } from "lucide-react";

type LibraryStatus = {
  available: boolean;
  reason?: string;
  rebecca: null | {
    profileId: string;
    revision: number;
    sourceSha256: string;
    audited: boolean;
    humanListeningReview: string;
    windowsExecution: string;
    localStudioReference: string;
  };
  crewDrafts: Array<{
    name: string;
    revision: number;
    status: string;
    audited: boolean;
    profileId: string | null;
  }>;
};

const EXPECTED_REBECCA_SHA =
  "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29";

export default function VoiceProfileSourceLibrary() {
  const [status, setStatus] = useState<LibraryStatus | null>(null);
  const [rebeccaFile, setRebeccaFile] = useState<File | null>(null);
  const [crewFile, setCrewFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const refresh = async () => {
    try {
      const response = await fetch("/api/voice-profile-worker/profile-library");
      const result = await response.json() as LibraryStatus & { error?: string };
      if (!response.ok) throw new Error(result.error ?? "Could not read the local profile library.");
      setStatus(result);
    } catch (error) {
      setStatus(null);
      setMessage(error instanceof Error ? error.message : "Local profile library is unavailable.");
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const upload = async (file: File, endpoint: string) => {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      const result = await response.json() as {
        error?: string;
        registered?: boolean;
        referenceReason?: string;
        verification?: { sourceSha256?: string; audited?: boolean; localStudioReference?: string };
        drafts?: string[];
        sourceSha256?: string;
      };
      if (!response.ok && response.status !== 202) {
        throw new Error(result.error ?? "The file was rejected.");
      }
      if (endpoint.endsWith("/rebecca/import")) {
        setMessage(result.registered
          ? `Exact source verified. Studio profile reference verified. Listening review remains pending; this is not a binding or likeness approval.`
          : `Exact source staged but not registered. ${result.referenceReason ?? "A local Studio profile reference is still required."}`);
        setRebeccaFile(null);
      } else {
        setMessage(`Markdown staged as revision 1, unaudited drafts only. Source SHA-256: ${result.sourceSha256 ?? "not returned"}.`);
        setCrewFile(null);
      }
      await refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "The file could not be staged.");
    } finally {
      setBusy(false);
    }
  };

  return <section className="max-w-3xl border border-border/40 bg-card/40 p-5 space-y-4">
    <div>
      <p className="font-mono text-xs uppercase tracking-wider text-primary/70">Independent local source library</p>
      <h2 className="mt-1 text-lg font-semibold">Import without binding</h2>
      <p className="mt-2 text-xs text-muted-foreground">
        Uploads go only to the loopback desktop worker and remain in its configured local Studio workspace.
        The hosted preview cannot access that workspace. No profile is bound to an ENGRAM here.
      </p>
    </div>

    <div className="rounded border border-border/50 p-3 text-xs">
      <b>Rebecca audited source</b>
      <p className="mt-1 break-all text-muted-foreground">Expected SHA-256: {EXPECTED_REBECCA_SHA}</p>
      <p className="mt-1 text-muted-foreground">A matching audit does not mean likeness approval. Listening review remains pending; Windows execution remains unverified.</p>
      {status?.rebecca && <p className="mt-2 text-emerald-300">
        Source staged · revision {status.rebecca.revision} · local Studio reference {status.rebecca.localStudioReference}
      </p>}
      {!status?.rebecca && <p className="mt-2 text-muted-foreground">No verified Rebecca source is staged in this local workspace.</p>}
      <label className="mt-3 flex w-fit cursor-pointer items-center gap-2 border border-border px-3 py-2">
        <FileUp className="h-4 w-4" /> Select original Rebecca JSON
        <input data-testid="rebecca-source-file" className="sr-only" type="file" accept=".json,application/json"
          onChange={(event) => setRebeccaFile(event.target.files?.[0] ?? null)} />
      </label>
      {rebeccaFile && <p className="mt-2 break-all text-muted-foreground">Selected: {rebeccaFile.name} ({rebeccaFile.size} bytes)</p>}
      <button type="button" disabled={!rebeccaFile || busy} className="mt-2 border border-primary/50 px-3 py-2 disabled:opacity-50"
        onClick={() => rebeccaFile && void upload(rebeccaFile, "/api/voice-profile-worker/profile-library/rebecca/import")}>
        Verify and stage exact source
      </button>
    </div>

    <div className="rounded border border-border/50 p-3 text-xs">
      <b>Crew Markdown drafts</b>
      <p className="mt-1 text-muted-foreground">Sasha Yakovleva, T-Bug, Arezo, and Ilex remain revision 1, unaudited, and unbound. No audio or acoustic data is created.</p>
      <p className="mt-1 text-muted-foreground">
        Staged: {status?.crewDrafts.length ? status.crewDrafts.map((draft) => `${draft.name} (unaudited)`).join(", ") : "none"}
      </p>
      <label className="mt-3 flex w-fit cursor-pointer items-center gap-2 border border-border px-3 py-2">
        <FileUp className="h-4 w-4" /> Select original crew Markdown
        <input data-testid="crew-source-file" className="sr-only" type="file" accept=".md,text/markdown,text/plain"
          onChange={(event) => setCrewFile(event.target.files?.[0] ?? null)} />
      </label>
      {crewFile && <p className="mt-2 break-all text-muted-foreground">Selected: {crewFile.name} ({crewFile.size} bytes)</p>}
      <button type="button" disabled={!crewFile || busy} className="mt-2 border border-primary/50 px-3 py-2 disabled:opacity-50"
        onClick={() => crewFile && void upload(crewFile, "/api/voice-profile-worker/profile-library/crew-drafts")}>
        Stage Markdown drafts
      </button>
    </div>

    <div className="flex flex-wrap items-center gap-3">
      <button type="button" disabled={busy} onClick={() => void refresh()}
        className="inline-flex items-center gap-2 border border-border px-3 py-2 text-xs disabled:opacity-50">
        <RefreshCw className="h-3.5 w-3.5" /> Refresh local status
      </button>
      {status?.available === false && <span className="text-xs text-amber-300">{status.reason ?? "Local Studio runtime unavailable."}</span>}
      {message && <span role="status" className="text-xs text-muted-foreground">{message}</span>}
    </div>
  </section>;
}
