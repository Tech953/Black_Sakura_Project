import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const workflowPath = resolve(
  import.meta.dirname,
  "../../../.github/workflows/desktop-build.yml",
);
const workflow = readFileSync(workflowPath, "utf8");
const builderConfigPath = resolve(
  import.meta.dirname,
  "../electron-builder.yml",
);
const builderConfig = readFileSync(builderConfigPath, "utf8");
const desktopMain = readFileSync(
  resolve(import.meta.dirname, "../src/main.ts"),
  "utf8",
);
const desktopBuildScript = readFileSync(
  resolve(import.meta.dirname, "../build.mjs"),
  "utf8",
);

function getJobSection(name) {
  const jobs = [...workflow.matchAll(/^  [a-z][a-z0-9_-]*:/gm)];
  const start = jobs.find((match) => match[0] === `  ${name}:`)?.index;
  if (start == null) return "";
  const nextStart = jobs.find((match) => match.index > start)?.index;
  return workflow.slice(start, nextStart ?? workflow.length);
}

function getStepSection(jobName, stepNamePrefix) {
  const job = getJobSection(jobName);
  const marker = `      - name: ${stepNamePrefix}`;
  const start = job.indexOf(marker);
  if (start < 0) return "";
  const remaining = job.slice(start);
  const nextStep = remaining
    .slice(marker.length)
    .search(/\n      - (?:name|uses):/);
  return remaining.slice(
    0,
    nextStep < 0 ? undefined : marker.length + nextStep,
  );
}

function getStepRunScript(jobName, stepNamePrefix) {
  const stepLines = getStepSection(jobName, stepNamePrefix).split("\n");
  const runIndex = stepLines.findIndex((line) => line.trim() === "run: |");
  if (runIndex < 0) return "";

  const scriptLines = [];
  for (const line of stepLines.slice(runIndex + 1)) {
    if (line.trim() && !line.startsWith("          ")) break;
    scriptLines.push(line.trim() ? line.slice(10) : "");
  }
  return `${scriptLines.join("\n").replace(/\n*$/, "")}\n`;
}

const cleanupScript = getStepRunScript(
  "cleanup-draft",
  "Delete failed draft release(s)",
);
const cleanupTag = "v9.9.9";
const cleanupOwnerId = "987654321-2";
const cleanupOwnerMarker = `<!-- engram-draft-owner:${cleanupOwnerId} -->`;
const sensitiveApiMarker = "TEST_GH_ERROR_BODY_TOKEN_SENTINEL";
const shellBehaviorTest = process.platform === "linux" ? it : it.skip;

function createOwnedDraft(id) {
  return {
    id: Number(id),
    tag_name: cleanupTag,
    draft: true,
    body: `Release notes\n${cleanupOwnerMarker}`,
  };
}

const fakeGhScript = [
  "#!/usr/bin/env node",
  "const fs = require('node:fs');",
  "const args = process.argv.slice(2);",
  "const fixture = JSON.parse(fs.readFileSync(process.env.GH_FIXTURE_PATH, 'utf8'));",
  "const endpoint = args.find((arg) => arg.startsWith('repos/'));",
  "const methodIndex = args.indexOf('-X');",
  "const method = methodIndex < 0 ? 'GET' : args[methodIndex + 1];",
  "if (method === 'DELETE') {",
  "  const releaseId = endpoint.split('/').at(-1);",
  "  if (fixture.failDeleteIds.includes(releaseId)) {",
  "    process.stderr.write(`HTTP 500 deleting release ${releaseId}\\n`);",
  "    process.exitCode = 1;",
  "  } else {",
  "    fs.appendFileSync(process.env.GH_DELETE_LOG_PATH, `${releaseId}\\n`);",
  "  }",
  "} else if (endpoint.includes('/releases?')) {",
  "  if (fixture.failListMessage) {",
  "    if (fixture.failListOutput) process.stdout.write(fixture.failListOutput);",
  "    process.stderr.write(fixture.failListMessage);",
  "    process.exitCode = 1;",
  "  } else {",
  "    for (const page of fixture.pages) process.stdout.write(`${JSON.stringify(page)}\\n`);",
  "  }",
  "} else {",
  "  const releaseId = endpoint.split('/').at(-1);",
  "  if (fixture.failGetIds.includes(releaseId)) {",
  "    if (fixture.failGetOutput) process.stdout.write(fixture.failGetOutput);",
  "    process.stderr.write(fixture.failGetMessage);",
  "    process.exitCode = 1;",
  "  } else {",
  "    const release = fixture.releases.find((item) => String(item.id) === releaseId);",
  "    if (!release) {",
  "      process.stderr.write(`HTTP 404 release ${releaseId} not found\\n`);",
  "      process.exitCode = 1;",
  "    } else {",
  "      process.stdout.write(JSON.stringify(release));",
  "    }",
  "  }",
  "}",
].join("\n");

function runCleanupScenario({
  pages,
  failDeleteIds = [],
  failListMessage = "",
  failListOutput = "",
  failGetIds = [],
  failGetMessage = "",
  failGetOutput = "",
}) {
  const tempRoot = mkdtempSync(join(tmpdir(), "desktop-cleanup-test-"));
  const binDir = join(tempRoot, "bin");
  const fixturePath = join(tempRoot, "fixture.json");
  const deleteLogPath = join(tempRoot, "deleted-ids.txt");
  const summaryPath = join(tempRoot, "step-summary.md");
  const releases = pages.flat();

  try {
    mkdirSync(binDir);
    writeFileSync(join(binDir, "gh"), fakeGhScript);
    chmodSync(join(binDir, "gh"), 0o755);
    writeFileSync(
      fixturePath,
      JSON.stringify({
        pages,
        releases,
        failDeleteIds,
        failListMessage,
        failListOutput,
        failGetIds,
        failGetMessage,
        failGetOutput,
      }),
    );

    const result = spawnSync("bash", ["-c", cleanupScript], {
      encoding: "utf8",
      env: {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        GH_TOKEN: "test-token",
        GH_FIXTURE_PATH: fixturePath,
        GH_DELETE_LOG_PATH: deleteLogPath,
        GITHUB_STEP_SUMMARY: summaryPath,
        OWNER_ID: cleanupOwnerId,
        REPO: "pyri-ai/engram",
        TAG: cleanupTag,
      },
    });

    return {
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      summary: readFileSync(summaryPath, "utf8"),
      deletedIds: existsSync(deleteLogPath)
        ? readFileSync(deleteLogPath, "utf8")
            .trim()
            .split(/\r?\n/)
            .filter(Boolean)
        : [],
    };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

const failedTagAttemptWithQueuedRetry = {
  failedAttempt: {
    ref: "refs/tags/v9.9.9",
    refType: "tag",
    draftReleaseId: 4101,
    result: "failure",
  },
  retryAttempt: {
    ref: "refs/tags/v9.9.9",
    refType: "tag",
    draftReleaseId: 4102,
    result: "queued",
  },
};

describe("desktop release workflow concurrency", () => {
  it("validates workflow syntax and trigger guards before release preparation", () => {
    const validationJob = getJobSection("validate_workflow_guards");
    const prepareJob = getJobSection("prepare-draft");

    expect(validationJob).toContain(
      "go install github.com/rhysd/actionlint/cmd/actionlint@v1.7.9",
    );
    expect(validationJob).toContain(
      'actionlint" .github/workflows/desktop-build.yml',
    );
    expect(validationJob).toContain(
      "vitest run scripts/desktop-build-concurrency.test.mjs",
    );
    expect(prepareJob).toContain("needs: validate_workflow_guards");
    for (const jobName of ["build", "android", "publish", "cleanup-draft"]) {
      expect(getJobSection(jobName)).toContain("validate_workflow_guards");
    }

    const pushTriggers = workflow.slice(
      workflow.indexOf("  push:"),
      workflow.indexOf("  pull_request:"),
    );
    const pullRequestTriggers = workflow.slice(
      workflow.indexOf("  pull_request:"),
      workflow.indexOf("\nconcurrency:"),
    );
    expect(pushTriggers).toContain('".github/workflows/desktop-build.yml"');
    expect(pullRequestTriggers).toContain(
      '".github/workflows/desktop-build.yml"',
    );
  });

  it("pairs each macOS runner with its intended CPU in both matrices", () => {
    for (const jobName of ["build", "llama-runtime-contract"]) {
      const job = getJobSection(jobName);
      expect(job).toMatch(/- os: macos-15\s+platform: (?:mac|darwin)\s+arch: arm64\b/);
      expect(job).toMatch(/- os: macos-15-intel\s+platform: (?:mac|darwin)\s+arch: x64\b/);
    }
  });

  it("keeps release links aligned for staging and fork builds", () => {
    const configuredRepo =
      "VITE_GITHUB_REPO: ${{ vars.VITE_GITHUB_REPO || github.repository }}";

    expect(workflow).toContain("node scripts/validate-release-repository.mjs");
    expect(workflow).toContain("RELEASE_SOURCE_REPO: ${{ github.repository }}");
    expect(workflow).toContain("RELEASE_EVENT_NAME: ${{ github.event_name }}");
    expect(workflow).toContain("RELEASE_REF_TYPE: ${{ github.ref_type }}");
    expect(workflow).toContain(configuredRepo);
    expect(workflow).toContain(
      "if: matrix.platform == 'linux' && (github.repository == 'Tech953/Ch-IO' || vars.VITE_GITHUB_REPO != '')",
    );
    expect(desktopBuildScript).toContain(
      '"process.env.VITE_GITHUB_REPO": JSON.stringify(releaseRepo)',
    );
    expect(desktopMain).toContain(
      "process.env.VITE_GITHUB_REPO?.trim() || \"Tech953/Ch-IO\"",
    );
    expect(desktopMain).toContain(
      "VITE_GITHUB_REPO: RELEASE_DOWNLOAD_REPO",
    );
  });

  it("creates one workflow-attempt-owned draft before the build matrix", () => {
    const prepareJob = getJobSection("prepare-draft");
    const buildJob = getJobSection("build");

    expect(prepareJob).toContain(
      "if: github.event_name == 'push' && github.ref_type == 'tag'",
    );
    expect(prepareJob).toMatch(
      /OWNER_ID:\s*\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/,
    );
    expect(prepareJob).toContain(
      'OWNER_MARKER="<!-- engram-draft-owner:${OWNER_ID} -->"',
    );
    expect(prepareJob).toMatch(/-f body="\$OWNER_MARKER"/);
    expect(prepareJob).toMatch(
      /Refusing to reuse same-tag draft\(s\).*not uniquely owned/s,
    );
    expect(prepareJob).toContain("a published release already uses this tag");
    expect(buildJob).toContain(
      "needs: [prepare-draft, validate_workflow_guards]",
    );
    expect(buildJob).toContain("github.event_name == 'workflow_dispatch'");
    expect(getJobSection("android")).toContain(
      "github.event_name == 'workflow_dispatch'",
    );
    expect(builderConfig).toContain("releaseType: draft");
    expect(builderConfig).toContain("workflow-attempt owner marker");
  });

  it("allows desktop publishing only for a tag push", () => {
    const buildJob = getJobSection("build");
    const packageStep = getStepSection("build", "Package installer");

    expect(buildJob).toContain("github.event_name == 'workflow_dispatch'");
    expect(packageStep).toMatch(
      /--publish \$\{\{\s*github\.event_name == 'push'\s*&&\s*github\.ref_type == 'tag'\s*&&\s*'always'\s*\|\|\s*'never'\s*\}\}/,
    );
  });

  it("attaches Android APKs only for a tag push", () => {
    const androidJob = getJobSection("android");
    const apkReleaseStep = getStepSection(
      "android",
      "Publish APK to draft release",
    );

    expect(androidJob).toContain("github.event_name == 'workflow_dispatch'");
    expect(apkReleaseStep).toContain(
      "if: github.event_name == 'push' && github.ref_type == 'tag'",
    );
    expect(apkReleaseStep).toContain(
      "RELEASE_ID: ${{ needs.prepare-draft.outputs.release_id }}",
    );
  });

  it("publishes publicly only after successful tag-push uploads", () => {
    const publishJob = getJobSection("publish");
    expect(publishJob).toContain(
      "needs: [build, android, prepare-draft, validate_workflow_guards]",
    );
    expect(publishJob).toMatch(
      /if: github\.event_name == 'push' && github\.ref_type == 'tag' && needs\.build\.result == 'success' && needs\.android\.result == 'success' && needs\.prepare-draft\.result == 'success' && needs\.validate_workflow_guards\.result == 'success'/,
    );
    expect(getStepSection("publish", "Un-draft the release")).toContain(
      "draft=false",
    );
  });

  it("requires native release signing credentials only for tagged desktop releases", () => {
    const signingStep = getStepSection(
      "build",
      "Require native release signing credentials",
    );
    expect(signingStep).toContain(
      "if: github.event_name == 'push' && github.ref_type == 'tag' && matrix.platform != 'linux'",
    );
    expect(signingStep).toContain(
      "required=(WIN_CSC_LINK WIN_CSC_KEY_PASSWORD)",
    );
    expect(signingStep).toContain(
      "required=(CSC_LINK CSC_KEY_PASSWORD APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID)",
    );
  });

  it("requires Android release signing while keeping manual tag dispatch artifact-only", () => {
    const androidJob = getJobSection("android");
    const signingStep = getStepSection(
      "android",
      "Require release signing secrets",
    );
    const apkReleaseStep = getStepSection(
      "android",
      "Publish APK to draft release",
    );

    expect(androidJob).toContain("github.event_name == 'workflow_dispatch'");
    expect(signingStep).toContain("ANDROID_KEYSTORE_BASE64");
    expect(signingStep).toContain("ANDROID_KEYSTORE_PASSWORD");
    expect(signingStep).not.toMatch(/^\s+if:/m);
    expect(apkReleaseStep).toContain(
      "if: github.event_name == 'push' && github.ref_type == 'tag'",
    );
    expect(getJobSection("publish")).toContain(
      "if: github.event_name == 'push' && github.ref_type == 'tag'",
    );
  });

  it("makes Android attachment, publication, and cleanup verify the same owner", () => {
    const androidJob = getJobSection("android");
    const publishJob = getJobSection("publish");
    const cleanupJob = getJobSection("cleanup-draft");

    expect(androidJob).toContain(
      "RELEASE_ID: ${{ needs.prepare-draft.outputs.release_id }}",
    );
    expect(androidJob).toMatch(
      /\.draft == true and \.tag_name == \$tag and \(\(\.body \/\/ ""\) \| contains\(\$owner\)\)/,
    );
    expect(publishJob).toContain(
      "DRAFT_RELEASE_ID: ${{ needs.prepare-draft.outputs.release_id }}",
    );
    expect(publishJob).toMatch(
      /\.draft == true and \.tag_name == \$tag and \(\(\.body \/\/ ""\) \| contains\(\$owner\)\)/,
    );
    expect(cleanupJob).toMatch(
      /\.draft == true and \.tag_name == \$tag and \(\(\.body \/\/ ""\) \| contains\(\$owner\)\)/,
    );
    expect(cleanupJob).toMatch(
      /CURRENT_RELEASE="\$\(gh api "repos\/\$REPO\/releases\/\$RELEASE_ID" 2>\/dev\/null\)"[\s\S]*contains\(\$owner\)[\s\S]*gh api -X DELETE/s,
    );
  });

  it("keeps a same-tag retry behind failed draft cleanup", () => {
    expect(workflow).toMatch(
      /group:\s*desktop-build-\$\{\{\s*github\.ref\s*\}\}/,
    );
    expect(workflow).toMatch(
      /cancel-in-progress:\s*\$\{\{\s*github\.ref_type\s*!=\s*'tag'\s*\}\}/,
    );

    expect(failedTagAttemptWithQueuedRetry.failedAttempt.ref).toBe(
      failedTagAttemptWithQueuedRetry.retryAttempt.ref,
    );
    expect(failedTagAttemptWithQueuedRetry.failedAttempt.refType).toBe("tag");
    expect(failedTagAttemptWithQueuedRetry.retryAttempt.result).toBe("queued");
    expect(
      failedTagAttemptWithQueuedRetry.failedAttempt.draftReleaseId,
    ).not.toBe(failedTagAttemptWithQueuedRetry.retryAttempt.draftReleaseId);
  });

  it("keeps manual runs excluded from draft cleanup", () => {
    const cleanupJob = getJobSection("cleanup-draft");
    expect(cleanupJob).toContain("github.event_name == 'push'");
    expect(cleanupJob).toContain("github.ref_type == 'tag'");
    expect(cleanupJob).toMatch(/\(failure\(\) \|\| cancelled\(\)\)/);
    expect(cleanupJob).not.toContain("workflow_dispatch");
    expect(workflow).toMatch(
      /if:\s*github\.event_name\s*==\s*'push'\s*&&\s*github\.ref_type\s*==\s*'tag'\s*&&\s*needs\.build\.result\s*==\s*'success'/,
    );
  });

  it("summarizes cleanup outcomes and fails on deletion errors", () => {
    expect(workflow).toContain('>> "$GITHUB_STEP_SUMMARY"');
    expect(workflow).toMatch(/Owned drafts found:/);
    expect(workflow).toMatch(/Release IDs deleted:/);
    expect(workflow).toMatch(/Release IDs with failed ownership lookup:/);
    expect(workflow).toMatch(/already clean/);
    expect(workflow).toContain('write_summary "lookup failed" "unknown"');
    expect(workflow).toMatch(
      /if gh api -X DELETE "repos\/\$REPO\/releases\/\$RELEASE_ID"; then/,
    );
    expect(workflow).toMatch(
      /write_summary "failed" "\$FOUND_COUNT" "\$DELETED_LIST" "\$FAILED_LIST" "\$SKIPPED_LIST"/,
    );
    expect(workflow).toMatch(/exit 1/);
  });

  describe("failed draft cleanup shell behavior", () => {
    shellBehaviorTest(
      "writes an already-clean summary when no drafts match",
      () => {
        expect(cleanupScript).toContain("set -euo pipefail");
        const result = runCleanupScenario({
          pages: [
            [
              { ...createOwnedDraft(901), tag_name: "v9.9.8" },
              { ...createOwnedDraft(902), draft: false },
              { ...createOwnedDraft(903), body: "owned by another attempt" },
            ],
          ],
        });

        expect(result.exitCode).toBe(0);
        expect(result.deletedIds).toEqual([]);
        expect(result.summary).toContain("- Tag: v9.9.9");
        expect(result.summary).toContain("- Owned drafts found: 0");
        expect(result.summary).toContain("- Release IDs deleted: none");
        expect(result.summary).toContain("- Result: already clean");
      },
    );

    shellBehaviorTest(
      "deletes multiple matching drafts and summarizes every deleted ID",
      () => {
        const result = runCleanupScenario({
          pages: [[createOwnedDraft(701)], [createOwnedDraft(702)]],
        });

        expect(result.exitCode).toBe(0);
        expect(result.deletedIds).toEqual(["701", "702"]);
        expect(result.summary).toContain("- Tag: v9.9.9");
        expect(result.summary).toContain("- Owned drafts found: 2");
        expect(result.summary).toMatch(/- Release IDs deleted: 701, ?702/);
        expect(result.summary).toContain("- Result: deleted owned draft(s)");
        expect(result.summary).not.toContain("failed deletion");
      },
    );

    shellBehaviorTest(
      "keeps the summary and exits nonzero after a partial API deletion failure",
      () => {
        const result = runCleanupScenario({
          pages: [
            [
              createOwnedDraft(801),
              createOwnedDraft(802),
              createOwnedDraft(803),
            ],
          ],
          failDeleteIds: ["802"],
        });

        expect(result.exitCode).toBe(1);
        expect(result.deletedIds).toEqual(["801", "803"]);
        expect(result.stderr).toContain("HTTP 500 deleting release 802");
        expect(result.summary).toContain("- Tag: v9.9.9");
        expect(result.summary).toContain("- Owned drafts found: 3");
        expect(result.summary).toMatch(/- Release IDs deleted: 801, ?803/);
        expect(result.summary).toContain(
          "- Release IDs that failed deletion: 802",
        );
        expect(result.summary).toContain("- Result: failed");
      },
    );

    shellBehaviorTest(
      "summarizes release-list lookup failures without leaking API output",
      () => {
        const sensitivePayload = `${sensitiveApiMarker}${"x".repeat(8192)}`;
        const result = runCleanupScenario({
          pages: [],
          failListMessage: `HTTP 403 ${sensitivePayload}`,
          failListOutput: `{"message":"${sensitivePayload}"}`,
        });

        expect(result.exitCode).toBe(1);
        expect(result.summary).toContain("- Tag: v9.9.9");
        expect(result.summary).toContain("- Owned drafts found: unknown");
        expect(result.summary).toContain("- Result: lookup failed");
        expect(result.summary.length).toBeLessThan(1000);
        expect(result.summary).not.toContain(sensitiveApiMarker);
        expect(result.stderr).toContain(
          "Failed to list release drafts for tag 'v9.9.9'.",
        );
        expect(result.stderr).not.toContain(sensitiveApiMarker);
        expect(result.stdout).not.toContain(sensitiveApiMarker);
      },
    );

    shellBehaviorTest(
      "records per-release lookup failures and still safely processes other drafts",
      () => {
        const sensitivePayload = `${sensitiveApiMarker}${"x".repeat(8192)}`;
        const result = runCleanupScenario({
          pages: [[createOwnedDraft(811), createOwnedDraft(812)]],
          failGetIds: ["811"],
          failGetMessage: `HTTP 403 ${sensitivePayload}`,
          failGetOutput: `{"message":"${sensitivePayload}"}`,
        });

        expect(result.exitCode).toBe(1);
        expect(result.deletedIds).toEqual(["812"]);
        expect(result.summary).toContain("- Tag: v9.9.9");
        expect(result.summary).toContain("- Owned drafts found: 2");
        expect(result.summary).toContain("- Release IDs deleted: 812");
        expect(result.summary).toContain(
          "- Release IDs with failed ownership lookup: 811",
        );
        expect(result.summary).toContain("- Result: lookup failed");
        expect(result.summary.length).toBeLessThan(1000);
        expect(result.summary).not.toContain(sensitiveApiMarker);
        expect(result.stderr).toContain(
          "Failed to recheck ownership for release ID 811.",
        );
        expect(result.stderr).not.toContain(sensitiveApiMarker);
        expect(result.stdout).not.toContain(sensitiveApiMarker);
      },
    );
  });

  it("rejects a signed macOS app from an unexpected Apple team", () => {
    expect(workflow).toMatch(
      /APP_DETAILS="\$\(codesign -dv --verbose=4 "\$APP" 2>&1\)/,
    );
    expect(workflow).toMatch(
      /ACTUAL_APPLE_TEAM_ID=.*sed -n 's\/\^TeamIdentifier=\/\/p'/,
    );
    expect(workflow).toMatch(/if \[ -n "\$\{APPLE_TEAM_ID:-\}" \]; then/);
    expect(workflow).toMatch(
      /if \[ "\$ACTUAL_APPLE_TEAM_ID" != "\$APPLE_TEAM_ID" \]; then/,
    );
    expect(workflow).toMatch(
      /macOS app signing identity .*uses Apple team .*expected/,
    );
    expect(workflow).toMatch(
      /APPLE_TEAM_ID is not configured; skipping expected Apple team identity verification/,
    );
  });

  it("requires bundled macOS executables to share the app signer", () => {
    expect(workflow).toMatch(
      /BUNDLED_BINARIES=\(\s*"\$APP\/Contents\/Resources\/bin\/ffmpeg"\s*"\$APP\/Contents\/Resources\/bin\/ffprobe"\s*\)/s,
    );
    expect(workflow).toMatch(
      /LLAMA_SERVER="\$APP\/Contents\/Resources\/llama\/bin\/llama-server"/,
    );
    expect(workflow).toMatch(
      /if \[ -f "\$LLAMA_SERVER" \]; then\s+BUNDLED_BINARIES\+=\("\$LLAMA_SERVER"\)/s,
    );
    expect(workflow).toMatch(
      /BINARY_SIGNING_IDENTITY=.*sed -n 's\/\^Authority=\/\/p'/,
    );
    expect(workflow).toMatch(
      /BINARY_APPLE_TEAM_ID=.*sed -n 's\/\^TeamIdentifier=\/\/p'/,
    );
    expect(workflow).toMatch(
      /if \[ "\$BINARY_SIGNING_IDENTITY" != "\$APP_SIGNING_IDENTITY" \] \|\|[\s\S]*"\$BINARY_APPLE_TEAM_ID" != "\$ACTUAL_APPLE_TEAM_ID"/,
    );
    expect(workflow).toMatch(
      /Nested executable .*uses signer .*expected app signer/,
    );
  });

  it("verifies video tools after silent NSIS installation", () => {
    expect(workflow).toMatch(
      /- name: Verify installed NSIS video tool signatures/,
    );
    expect(workflow).toMatch(/-ArgumentList @\("\/S", "\/D=\$installDir"\)/);
    expect(workflow).toMatch(
      /Join-Path \$installDir "resources\\bin\\ffmpeg\.exe"/,
    );
    expect(workflow).toMatch(
      /Join-Path \$installDir "resources\\bin\\ffprobe\.exe"/,
    );
    expect(workflow).toMatch(
      /Get-AuthenticodeSignature \(Resolve-Path \$file\)\.Path/,
    );
    expect(workflow).toMatch(
      /NSIS installed video-tool verification failed \(installer: \$reportedInstaller\)/,
    );
    expect(workflow).toMatch(
      /finally \{[\s\S]*Remove-Item -LiteralPath \$installDir -Recurse -Force/,
    );
  });

  it("runs packaged video tools on every native installer runner", () => {
    expect(workflow).toMatch(
      /- name: Verify packaged video tools \(Linux\/macOS\)\s+if: matrix\.platform != 'win'[\s\S]*linux-unpacked\/resources\/bin[\s\S]*Contents\/Resources\/bin[\s\S]*"\$FILE" -version/,
    );
    expect(workflow).toMatch(
      /- name: Verify packaged video tools \(Windows\)\s+if: matrix\.platform == 'win'[\s\S]*win-unpacked\\resources\\bin[\s\S]*"ffmpeg\.exe", "ffprobe\.exe"[\s\S]*& \$file -version/,
    );
  });

  it("requires timestamp signer certificates for Windows video tools", () => {
    const timestampChecks =
      workflow.match(/\$signature\.TimeStamperCertificate/g) ?? [];
    expect(timestampChecks.length).toBeGreaterThanOrEqual(2);
    expect(workflow).toMatch(
      /if \(\$null -eq \$signature\.TimeStamperCertificate\) \{\s+throw "Bundled video tool is missing an Authenticode timestamp signer certificate: \$file"/s,
    );
    expect(workflow).toMatch(
      /if \(\$null -eq \$signature\.TimeStamperCertificate\) \{\s+throw "Installed video tool is missing an Authenticode timestamp signer certificate: \$file"/s,
    );
    expect(workflow).toMatch(
      /timestamp signer: \$\(\$signature\.TimeStamperCertificate\.Subject\)/,
    );
  });

  it("extracts and verifies the Windows portable ZIP before smoke testing", () => {
    expect(workflow).toMatch(
      /- name: Verify Windows portable ZIP completeness/,
    );
    expect(workflow).toMatch(
      /id: windows_zip_check[\s\S]*Expand-Archive -LiteralPath \$zip\.FullName -DestinationPath \$extractDir -Force/,
    );
    expect(workflow).toMatch(
      /run verify:windows-zip -- [\s\S]*--unpacked \(Join-Path \$releaseDir "win-unpacked"\)[\s\S]*--extracted \$extractDir[\s\S]*--diagnostics \$diagnosticsPath/,
    );
    expect(workflow).toMatch(
      /- name: Collect packaged smoke diagnostics\s+if: always\(\)/,
    );
  });

  it("uploads bounded diagnostics and verifies an expected failure on native runners", () => {
    const buildStart = workflow.indexOf("\n  build:");
    const buildEnd = workflow.indexOf(
      "\n  llama-runtime-contract:",
      buildStart,
    );
    const buildJob = workflow.slice(buildStart, buildEnd);

    expect(buildJob).toMatch(
      /- name: Probe packaged failure diagnostics\s+id: packaged_diagnostics_probe\s+if: always\(\) && steps\.packaged_smoke\.outcome == 'success'\s+continue-on-error: true[\s\S]*ENGRAM_PACKAGED_DIAGNOSTICS_PROBE:\s+"1"/,
    );
    expect(buildJob).toMatch(
      /intentional diagnostics probe: health check failure/,
    );
    expect(buildJob).toMatch(
      /- name: Collect packaged smoke diagnostics\s+if: always\(\)[\s\S]*collect-smoke-diagnostics\.mjs/,
    );
    expect(buildJob).toMatch(
      /- name: Verify packaged failure diagnostics\s+if: always\(\) && steps\.packaged_diagnostics_probe\.outcome == 'failure'[\s\S]*verify-smoke-diagnostics\.mjs/,
    );
    expect(buildJob).toMatch(
      /- name: Upload packaged smoke diagnostics\s+if: always\(\)/,
    );
    expect(buildJob).not.toContain(
      "steps.windows_zip_check.outcome == 'failure'",
    );
  });

  it("runs fixture cache tests before the pre-release packaged smoke", () => {
    const preReleaseJob = workflow.indexOf("\n  pre-release-smoke:");
    const fixtureTests = workflow.indexOf(
      "- name: Run desktop fixture cache tests",
      preReleaseJob,
    );
    const packagedSmoke = workflow.indexOf(
      "- name: Smoke test packaged app",
      preReleaseJob,
    );

    expect(preReleaseJob).toBeGreaterThanOrEqual(0);
    expect(fixtureTests).toBeGreaterThan(preReleaseJob);
    expect(packagedSmoke).toBeGreaterThan(fixtureTests);
    expect(workflow.slice(fixtureTests, packagedSmoke)).toContain(
      "pnpm --filter @workspace/desktop run test",
    );
  });
});
