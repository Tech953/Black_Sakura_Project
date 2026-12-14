import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

// Keep one synchronous render below Node's default five-minute request timeout.
const WORKER_TIMEOUT_MS = 4 * 60 * 1000;
const MAX_WORKER_OUTPUT_CHARS = 4 * 1024 * 1024;
const MAX_DIAGNOSTICS_CHARS = 64 * 1024;
const RESULT_PREFIX = "ENGRAM_VOICE_RESULT=";

type WorkerConfig = {
  pythonExecutable: string;
  bridgeRoot: string;
  appRoot: string;
  workspace: string;
  modelRoot: string;
};

export type VoiceWorkerReply = {
  result: unknown;
  automaticallyApproved: false;
};

export function voiceWorkerUnavailableReason(): string | null {
  if (process.env.HOST !== "127.0.0.1" || process.env.VOICE_STUDIO_LOCAL_ONLY !== "1")
    return "Local rendering is only enabled in the loopback-only desktop app.";
  if (
    !process.env.VOICE_STUDIO_ROOT ||
    !process.env.VOICE_STUDIO_APP_ROOT ||
    !process.env.VOICE_STUDIO_PYTHON ||
    !process.env.VOICE_STUDIO_WORKSPACE ||
    !process.env.VOICE_STUDIO_MODEL_ROOT
  )
    return "Install Voice Profile Studio 3.0 for this Windows user, then restart ENGRAM.";
  return null;
}

export function getVoiceWorkerConfig(): WorkerConfig | null {
  // The runtime owns local model files and can deny network access inside its
  // process. Never enable this worker in a hosted / proxy-facing API process.
  if (voiceWorkerUnavailableReason()) return null;

  const bridgeRoot = process.env.VOICE_STUDIO_ROOT;
  const appRoot = process.env.VOICE_STUDIO_APP_ROOT;
  const pythonExecutable = process.env.VOICE_STUDIO_PYTHON;
  const workspace = process.env.VOICE_STUDIO_WORKSPACE;
  const modelRoot = process.env.VOICE_STUDIO_MODEL_ROOT;
  if (!bridgeRoot || !appRoot || !pythonExecutable || !workspace || !modelRoot) return null;
  if (![bridgeRoot, appRoot, pythonExecutable, workspace, modelRoot].every(isAbsolute))
    return null;

  return {
    bridgeRoot: resolve(bridgeRoot),
    appRoot: resolve(appRoot),
    pythonExecutable: resolve(pythonExecutable),
    workspace: resolve(workspace),
    modelRoot: resolve(modelRoot),
  };
}

export async function runVoiceTask(
  operation: "health" | "generate" | "transcribe" | "capabilities" | "profile_check",
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<VoiceWorkerReply> {
  const config = getVoiceWorkerConfig();
  if (!config) throw new Error("Local voice rendering is not configured for this app.");

  const integrationDir = join(config.bridgeRoot, "integration");
  const requiredPaths = [
    join(integrationDir, "local_worker.py"),
    join(config.appRoot, "voice_studio"),
    join(config.modelRoot, "manifest.json"),
    config.workspace,
    config.pythonExecutable,
  ];
  for (const path of requiredPaths) {
    try {
      await lstat(path);
    } catch {
      throw new Error("The packaged local voice runtime is incomplete.");
    }
  }

  const request = JSON.stringify({
    schema_version: "1.0.0",
    operation,
    workspace: config.workspace,
    model_root: config.modelRoot,
    args,
  });

  return new Promise((resolveReply, rejectReply) => {
    const bootstrap =
      "import sys; " +
      `sys.path.insert(0, ${JSON.stringify(config.appRoot)}); ` +
      `sys.path.insert(0, ${JSON.stringify(config.bridgeRoot)}); ` +
      "from integration.local_worker import main; raise SystemExit(main())";
    const child = spawn(
      config.pythonExecutable,
      ["-c", bootstrap],
      {
        cwd: config.bridgeRoot,
        shell: false,
        windowsHide: true,
        env: {
          PATH: process.env.PATH ?? "",
          ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
          ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
          ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
          ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
          PYTHONPATH: [
            config.bridgeRoot,
            config.appRoot,
          ].join(delimiter),
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
          VOICE_STUDIO_MODEL_ROOT: config.modelRoot,
          HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1",
          HF_HUB_DISABLE_TELEMETRY: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const decoder = new StringDecoder("utf8");
    let pending = "";
    let lastResult: string | null = null;
    let diagnostics = "";
    let finished = false;
    const abortWorker = () => {
      child.kill();
      finish(new Error("Local voice task canceled."));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("Local voice worker timed out."));
    }, WORKER_TIMEOUT_MS);

    function finish(error?: Error, reply?: VoiceWorkerReply) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortWorker);
      if (error) rejectReply(error);
      else if (reply) resolveReply(reply);
      else rejectReply(new Error("Local voice worker returned no result."));
    }

    function consume(chunk: string) {
      pending += chunk;
      if (pending.length > MAX_WORKER_OUTPUT_CHARS) {
        child.kill();
        finish(new Error("Local voice worker output exceeded its limit."));
        return;
      }
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        if (line.startsWith(RESULT_PREFIX))
          lastResult = line.slice(RESULT_PREFIX.length);
        else diagnostics = (diagnostics + line + "\n").slice(-MAX_DIAGNOSTICS_CHARS);
        newline = pending.indexOf("\n");
      }
    }

    child.stdout.on("data", (chunk: Buffer) => consume(decoder.write(chunk)));
    child.stderr.on("data", (chunk: Buffer) => {
      diagnostics = (diagnostics + chunk.toString("utf8")).slice(-MAX_DIAGNOSTICS_CHARS);
    });
    child.on("error", () => finish(new Error("Could not start the local voice worker.")));
    child.stdin.on("error", () => finish(new Error("Could not send a task to the local voice worker.")));
    child.on("close", (code) => {
      consume(decoder.end() + "\n");
      if (finished) return;
      try {
        if (lastResult === null) throw new Error("Worker returned no result.");
        const parsed = JSON.parse(lastResult) as {
          ok?: boolean;
          result?: unknown;
          error?: string;
        };
        if (!parsed.ok || code !== 0)
          throw new Error(parsed.error || "Worker task failed.");
        finish(undefined, { result: parsed.result, automaticallyApproved: false });
      } catch {
        // Do not return tracebacks or local file paths to the web client.
        finish(new Error("The local voice worker could not complete the request."));
      }
    });
    if (signal?.aborted) {
      abortWorker();
      return;
    }
    signal?.addEventListener("abort", abortWorker, { once: true });
    child.stdin.end(request);
  });
}

export async function readVerifiedVoiceAudio(
  generationId: string,
  expectedSha256: string,
): Promise<Buffer> {
  const config = getVoiceWorkerConfig();
  if (!config) throw new Error("Local voice rendering is not configured for this app.");
  if (!/^gen_[a-f0-9]{16}$/.test(generationId))
    throw new Error("Invalid generation ID.");
  if (!/^[a-f0-9]{64}$/.test(expectedSha256))
    throw new Error("Invalid audio checksum.");

  const generationDir = join(config.workspace, "generations", generationId);
  const auditPath = join(generationDir, "audit.json");
  const audioPath = join(generationDir, "generated.wav");
  const [auditStat, audioStat] = await Promise.all([lstat(auditPath), lstat(audioPath)]);
  if (!auditStat.isFile() || auditStat.isSymbolicLink() ||
      !audioStat.isFile() || audioStat.isSymbolicLink())
    throw new Error("Generated audio is not a regular local file.");

  const audit = JSON.parse(await readFile(auditPath, "utf8")) as {
    id?: string;
    generation_performed?: boolean;
    status?: string;
    files?: Array<{ name?: string; sha256?: string }>;
  };
  const recordedHash = audit.files?.find((file) => file.name === "generated.wav")?.sha256;
  if (audit.id !== generationId || audit.generation_performed !== true ||
      audit.status !== "ready_for_listening_review" || recordedHash !== expectedSha256)
    throw new Error("The saved generation audit does not match this audio.");

  const bytes = await readFile(audioPath);
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (actualHash !== expectedSha256) throw new Error("Generated audio checksum mismatch.");
  return bytes;
}
