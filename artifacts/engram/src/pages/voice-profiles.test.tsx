import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VoiceProfiles from "./voice-profiles";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const audioSha = "a".repeat(64);
const sourceSha = "975749ec79ecdf5a853e6274d6a9c09f0388adec8a56a1c638b4eeb318524cd5";
const suppliedAudioSha = "808e760f4d0385596328fe77b3db0ec0c28e86e0687200f18067cb9c7066e776";
const audit = {
  id: "gen_0123456789abcdef",
  profileId: "voice_57373fea79f3473e",
  status: "ready_for_listening_review",
  files: [{ name: "generated.wav", sha256: audioSha, bytes: 1024 }],
  evaluation: { passed: true, integrityPassed: true },
};
const engrams = [{
  id: 1,
  name: "Rebecca",
  title: "Test persona",
  voiceBinding: {
    profileId: "voice_57373fea79f3473e",
    libraryId: "local",
    schemaVersion: "1.0.0",
    selectedReferenceStyle: "concern",
    renderPreferences: null,
    profileSnapshot: {},
    boundAt: "2026-10-15T12:00:00.000Z",
    lastRender: {
      generationId: "gen_0123456789abcdef",
      audioSha256: audioSha,
      renderedAt: "2026-10-15T12:00:00.000Z",
      status: "ready_for_listening_review",
      automaticallyApproved: false as const,
    },
  },
}];

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(VoiceProfiles)));
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  localStorage.clear();
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/engrams") return jsonResponse(engrams);
    if (url === "/api/voice-profile-worker/status")
      return jsonResponse({ available: false, reason: "Loopback renderer unavailable in tests." });
    if (url === "/api/voice-profile-worker/profile-library")
      return jsonResponse({ available: false, reason: "No local registry in tests.", rebecca: null, crewDrafts: [] });
    if (url === "/api/voice-profile-worker/profile-library/rebecca/import" && init?.method === "POST")
      return jsonResponse({ error: "Rebecca source SHA-256 mismatch.", registered: false }, 422);
    if (url === "/api/voice-profile-worker/engrams/1/renders") {
      return jsonResponse([{
        generationId: audit.id,
        status: audit.status,
        durationSeconds: 2.4,
        audioSha256: audioSha,
        completedAt: "2026-10-15T12:00:00.000Z",
        wordCheck: { passed: true, audio_sha256: audioSha },
        generationAudit: audit,
        humanReview: {},
        automaticallyApproved: false,
        audioUrl: "/api/test-audio",
      }]);
    }
    if (url === "/api/engrams/1/voice-binding" && init?.method === "PUT")
      return jsonResponse({ success: true });
    return jsonResponse({ error: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("voice profile generation audit UI", () => {
  it("offers exact-file source staging without binding or uploading to a cloud service", async () => {
    mount();
    await settle();
    expect(container.textContent).toContain("Import without binding");
    expect(container.textContent).toContain("Expected SHA-256");
    const file = new File(["test-only bytes"], "Rebecca_Final_Audited_Voice_Profile.json", {
      type: "application/json",
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="rebecca-source-file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    act(() => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Verify and stage exact source"))?.click();
    });
    await settle();
    const upload = fetchMock.mock.calls.find(([url, init]) =>
      String(url) === "/api/voice-profile-worker/profile-library/rebecca/import" &&
      init?.method === "POST");
    expect(upload?.[1]?.headers).toEqual({ "Content-Type": "application/octet-stream" });
    expect(upload?.[1]?.body).toBe(file);
    expect(container.textContent).toContain("SHA-256 mismatch");
  });

  it("loads the example with distinct source-audit and supplied-audio hashes", async () => {
    mount();
    await settle();
    act(() => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Load audited example profile"))?.click();
    });

    expect(container.querySelector<HTMLInputElement>('input[value="voice_57373fea79f3473e"]')).not.toBeNull();
    expect(container.querySelector("textarea")?.value).toContain("Non-canon archive simulation");
    expect(container.textContent).toContain(sourceSha);
    expect(container.textContent).toContain(suppliedAudioSha);
    expect(container.textContent).toContain("not treated as the same render");
  });

  it("imports profile audit metadata without claiming that audio was uploaded", async () => {
    mount();
    await settle();
    const file = new File([JSON.stringify({
      profile: { profile_id: "voice_57373fea79f3473e", name: "Test profile" },
      verification: { status: "audited" },
      generation_audit: {
        id: audit.id,
        profile_id: audit.profileId,
        status: audit.status,
        generation_performed: true,
        spoken_text: "Sample phrase.",
        duration_seconds: 2.4,
        files: audit.files,
        word_check: { passed: true, audio_sha256: audioSha },
      },
    })], "profile.json", { type: "application/json" });
    Object.defineProperty(file, "text", {
      value: async () => JSON.stringify({
        profile: { profile_id: "voice_57373fea79f3473e", name: "Test profile" },
        verification: { status: "audited" },
        generation_audit: {
          id: audit.id,
          profile_id: audit.profileId,
          status: audit.status,
          generation_performed: true,
          spoken_text: "Sample phrase.",
          duration_seconds: 2.4,
          files: audit.files,
          word_check: { passed: true, audio_sha256: audioSha },
        },
      }),
    });
    const input = container.querySelector<HTMLInputElement>('[data-testid="engram-profile-import-file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    expect(container.querySelector<HTMLInputElement>('input[value="voice_57373fea79f3473e"]')).not.toBeNull();
    expect(container.textContent).toContain("No audio files or generation audits were uploaded");
    act(() => {
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("Bind profile"))?.click();
    });
    await settle();
    const bindRequest = fetchMock.mock.calls.find(([url, init]) =>
      String(url) === "/api/engrams/1/voice-binding" && init?.method === "PUT");
    expect(bindRequest).toBeDefined();
    const body = JSON.parse(String(bindRequest?.[1]?.body));
    expect(body.profileSnapshot.verification).toEqual({ status: "audited" });
    expect(body.profileSnapshot.generationAudit.files[0].sha256).toBe(audioSha);
    expect(body.profileSnapshot.generationAudit.word_check.audio_sha256).toBe(audioSha);
  });

  it("shows saved generation audit details alongside the exact audio hash", async () => {
    mount();
    await settle();
    expect(container.textContent).toContain("Previous verified renders");
    expect(container.textContent).toContain(audioSha);
    expect(container.textContent).toContain("gen_0123456789abcdef");
    const summaries = [...container.querySelectorAll("summary")];
    expect(summaries.some((summary) => summary.textContent?.includes("Generation audit report"))).toBe(true);
    expect(container.textContent).toContain('"integrityPassed": true');
    expect(container.textContent).toContain("Not approved");
  });
});
