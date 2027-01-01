export type VoiceGenerationAudit = {
  id?: string;
  profile_id?: string;
  status?: string;
  generation_performed?: boolean;
  duration_seconds?: number;
  sample_rate_hz?: number;
  spoken_text?: string;
  word_check?: Record<string, unknown> | null;
  files?: Array<{ name?: string; sha256?: string; bytes?: number }>;
  [key: string]: unknown;
};

export type VoiceAuditCheck = {
  id: string;
  passed: boolean;
  detail: string;
};

export type VoiceAuditEvaluation = {
  passed: boolean;
  integrityPassed: boolean;
  checks: VoiceAuditCheck[];
  warnings: string[];
};

export function evaluateVoiceGenerationAudit(
  audit: VoiceGenerationAudit,
  expected: { profileId: string; text: string },
): VoiceAuditEvaluation {
  const audio = audit.files?.find((file) => file.name === "generated.wav");
  const wordCheck = audit.word_check;
  const checks: VoiceAuditCheck[] = [
    {
      id: "generation-performed",
      passed: audit.generation_performed === true,
      detail: "Renderer explicitly reports that synthesis was performed.",
    },
    {
      id: "reviewable-status",
      passed: audit.status === "ready_for_listening_review",
      detail: "Output is marked ready for listening review.",
    },
    {
      id: "generation-id",
      passed: typeof audit.id === "string" && /^gen_[a-f0-9]{16}$/.test(audit.id),
      detail: "Generation has a valid stable ID.",
    },
    {
      id: "profile-match",
      passed: audit.profile_id === expected.profileId,
      detail: "Generation profile ID matches the queued profile.",
    },
    {
      id: "audio-hash",
      passed: typeof audio?.sha256 === "string" && /^[a-f0-9]{64}$/.test(audio.sha256),
      detail: "Generated WAV has a valid SHA-256 in the renderer audit.",
    },
    {
      id: "audio-size",
      passed: Number.isSafeInteger(audio?.bytes) && (audio?.bytes ?? 0) > 0,
      detail: "Generated WAV has a positive audited byte count.",
    },
    {
      id: "spoken-text",
      passed: audit.spoken_text === expected.text,
      detail: "Renderer-reported spoken text exactly matches the requested test line.",
    },
    {
      id: "duration",
      passed: typeof audit.duration_seconds === "number" &&
        Number.isFinite(audit.duration_seconds) && audit.duration_seconds > 0,
      detail: "Generation has a positive finite duration.",
    },
    {
      id: "sample-rate",
      passed: Number.isSafeInteger(audit.sample_rate_hz) &&
        (audit.sample_rate_hz ?? 0) >= 16_000 && (audit.sample_rate_hz ?? 0) <= 48_000,
      detail: "Generated audio sample rate is within the supported 16–48 kHz range.",
    },
  ];
  if (wordCheck && typeof wordCheck === "object") {
    checks.push({
      id: "word-check-hash",
      passed: wordCheck.audio_sha256 === audio?.sha256,
      detail: "ASR word-check record is linked to this exact generated WAV hash.",
    });
    checks.push({
      id: "spoken-word-check",
      passed: wordCheck.passed === true,
      detail: "Automated spoken-word check passes its recorded threshold.",
    });
  } else {
    checks.push({
      id: "word-check-present",
      passed: false,
      detail: "No automated spoken-word check is present.",
    });
  }
  const warnings = [
    "Automated word agreement does not assess speaker identity, likeness, source bleed, naturalness, or expressive fidelity.",
    "A passing technical audit is not human approval; listen to this exact SHA-256 before rating it.",
  ];
  if (wordCheck?.passed !== true) warnings.unshift("Automated spoken-word check did not pass its configured threshold.");
  const integrityPassed = checks
    .filter((check) => check.id !== "spoken-word-check" && check.id !== "word-check-present")
    .every((check) => check.passed);
  return { passed: checks.every((check) => check.passed), integrityPassed, checks, warnings };
}

export function storedVoiceGenerationAudit(audit: VoiceGenerationAudit): Record<string, unknown> {
  const files = Array.isArray(audit.files)
    ? audit.files.map((file) => ({
        name: file.name ?? null,
        sha256: file.sha256 ?? null,
        bytes: file.bytes ?? null,
      }))
    : [];
  const safeMetadata = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(safeMetadata);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !/(path|root|workspace|directory)/i.test(key))
      .map(([key, child]) => [key, safeMetadata(child)]));
  };
  return {
    id: audit.id ?? null,
    profileId: audit.profile_id ?? null,
    status: audit.status ?? null,
    generationPerformed: audit.generation_performed === true,
    durationSeconds: audit.duration_seconds ?? null,
    sampleRateHz: audit.sample_rate_hz ?? null,
    spokenText: audit.spoken_text ?? null,
    wordCheck: safeMetadata(audit.word_check ?? null),
    files,
    renderer: safeMetadata(audit.renderer ?? null),
    requestedStyle: audit.requested_style ?? null,
    modelManifest: safeMetadata(audit.model_manifest ?? null),
    quality: safeMetadata(audit.quality ?? null),
    processing: safeMetadata(audit.processing ?? null),
    reference: safeMetadata(audit.reference ?? null),
    spectrum: safeMetadata(audit.spectrum ?? null),
  };
}
