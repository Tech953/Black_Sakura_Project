import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VoiceProfiles from "./voice-profiles";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@clerk/react", () => ({
  useAuth: () => ({ getToken: vi.fn(async () => "fixture-token") }),
}));

const PROFILE_SHA = "8578d43205553dc022c8784edaef52cbf6f527d6111aeb52e93feff518c20a29";
const bindingResponse = {
  engramId: 580,
  profile: {
    profileId: "voice_57373fea79f3473e",
    profileRevision: 2,
    schemaVersion: "1.0.0",
    sourceSha256: PROFILE_SHA,
  },
  importedAt: "2026-01-01T00:00:00.000Z",
  binding: {
    profileId: "voice_57373fea79f3473e",
    profileRevision: 2,
    schemaVersion: "1.0.0",
    sourceSha256: PROFILE_SHA,
    engramId: 580,
    boundAt: "2026-01-01T00:00:00.000Z",
  },
  speechReady: false,
  speechReadiness: "not_verified_task902_metadata_only",
};

const libraryResponse = {
  localOnly: true,
  available: true,
  rebecca: {
    profileId: "voice_57373fea79f3473e",
    revision: 2,
    sourceSha256: PROFILE_SHA,
    audited: true,
    humanListeningReview: "pending",
    windowsExecution: "unverified",
    localStudioReference: "verified",
  },
  crewDrafts: [],
};

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(createElement(VoiceProfiles)));
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function installFetch(hostStatus: Record<string, unknown>, binding: Record<string, unknown> | { error: string; status: number } = bindingResponse) {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") throw new Error(`This page must not write bindings: ${method} ${url}`);
    if (url.endsWith("/api/engrams/580/voice-binding")) {
      if ("status" in binding && typeof binding.status === "number") {
        return Response.json({ error: binding.error }, { status: binding.status });
      }
      return Response.json(binding);
    }
    if (url.endsWith("/api/voice-call/host/status")) return Response.json(hostStatus);
    if (url.endsWith("/api/voice-profile-worker/profile-library")) return Response.json(libraryResponse);
    throw new Error(`Unexpected request: ${url} ${method}`);
  });
  vi.stubGlobal("fetch", fetchMock);
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("voice profiles page", () => {
  it("shows the approved binding read-only and never offers binding writes or renders", async () => {
    installFetch({
      speechReady: true,
      localOnly: true,
      engramId: 580,
      profileId: "voice_57373fea79f3473e",
      revision: 2,
      reason: "The approved local Rebecca voice is ready. Human listening review remains pending.",
      humanListeningReview: "pending",
      automaticallyApproved: false,
    });
    mount();
    await settle();
    await settle();

    const bindingCard = container.querySelector('[data-testid="card-task902-binding"]')?.textContent ?? "";
    expect(bindingCard).toContain("Approved binding recorded for this account.");
    expect(bindingCard).toContain("voice_57373fea79f3473e");
    expect(bindingCard).toContain(PROFILE_SHA);
    const readiness = container.querySelector('[data-testid="card-live-call-readiness"]')?.textContent ?? "";
    expect(readiness).toContain("Spoken replies are ready for ENGRAM #580");
    expect(readiness).toContain("Human listening review remains pending");
    expect(container.textContent).toContain("Import without binding");
    expect(container.textContent).toContain("does not create a binding");
    // No PUT/DELETE binding write and no render submission happens from this page.
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET").toUpperCase() === "GET")).toBe(true);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/voice-call/host/jobs"))).toBe(false);
  });

  it("fails closed when no binding exists or the local Studio runtime is unverified", async () => {
    installFetch(
      {
        speechReady: false,
        localOnly: true,
        engramId: null,
        reason: "No approved Rebecca voice binding exists for this account.",
      },
      { error: "Stop: verify the existing account and writable Rebecca continuation #580.", status: 409 },
    );
    mount();
    await settle();
    await settle();

    const bindingCard = container.querySelector('[data-testid="card-task902-binding"]')?.textContent ?? "";
    expect(bindingCard).toContain("#580");
    expect(bindingCard).toContain("Stop: verify the existing account");
    const readiness = container.querySelector('[data-testid="card-live-call-readiness"]')?.textContent ?? "";
    expect(readiness).toContain("Spoken replies are unavailable.");
    expect(readiness).toContain("No approved Rebecca voice binding exists");
    expect(readiness).toContain("Text replies remain available.");
  });
});
