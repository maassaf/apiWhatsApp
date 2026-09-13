import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface ApprovalFixture {
  [key: string]: unknown;
  schemaVersion: number;
  kind: string;
  approved: boolean;
  candidate: {
    version: string;
    revision: string;
    imageId: string;
    bundleChecksumsSha256: string;
  };
  rollback: {
    version: string;
    revision: string;
    imageId: string;
    migrationRelationship: string;
    rollbackPolicy: string;
    databaseCompatibilityAcknowledged: boolean;
    automaticDatabaseDowngradePerformed: boolean;
    automaticDatabaseDowngradeProvenSafe: boolean;
  };
  certification: {
    passed: boolean;
    checkedAt: string;
    reportSha256: string;
    environmentSha256: string;
    gateNames: string[];
  };
  provenance: {
    candidateRcRunId: string;
    transitionRunId: string;
    transitionPlanSha256: string;
    certificationRunId: string;
  };
  automationBoundaries: Record<string, boolean>;
}

interface Fixture {
  root: string;
  approvalDir: string;
  outputDir: string;
  candidatePackagePath: string;
  releaseJsonPath: string;
  approval: ApprovalFixture;
}

interface PublicationResult {
  validated?: boolean;
  ready?: boolean;
  published?: boolean;
  error?: string;
  version?: string;
  revision?: string;
  tag?: string;
  approvalSha256?: string;
  planSha256?: string;
  evidenceSha256?: string;
}

interface PublicationPlanFixture {
  schemaVersion: number;
  kind: string;
  ready: boolean;
  repository: string;
  candidate: { version: string; revision: string; imageId: string };
  tag: { name: string; annotated: boolean; targetRevision: string };
  approval: { runId: string; evidenceSha256: string };
  ci: { runId: string; revision: string; conclusion: string };
  release: {
    title: string;
    draft: boolean;
    prerelease: boolean;
    requiredAssets: string[];
  };
}

const scriptPath = resolve("scripts/release-publication-evidence.mjs");
const candidateRevision = "a".repeat(40);
const rollbackRevision = "b".repeat(40);
const imageId = `sha256:${"c".repeat(64)}`;
const rollbackImageId = `sha256:${"d".repeat(64)}`;
const approvalRunId = "4004";
const ciRunId = "5005";
const repository = "example/apiWhatsApp";

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function buildApproval(): ApprovalFixture {
  return {
    schemaVersion: 1,
    kind: "api-whatsapp-release-approval-evidence",
    approved: true,
    candidate: {
      version: "1.2.3",
      revision: candidateRevision,
      imageId,
      bundleChecksumsSha256: "e".repeat(64),
    },
    rollback: {
      version: "1.2.2",
      revision: rollbackRevision,
      imageId: rollbackImageId,
      migrationRelationship: "same_schema",
      rollbackPolicy: "application_image_rollback_without_schema_change",
      databaseCompatibilityAcknowledged: false,
      automaticDatabaseDowngradePerformed: false,
      automaticDatabaseDowngradeProvenSafe: false,
    },
    certification: {
      passed: true,
      checkedAt: "2026-09-13T17:00:00.000Z",
      reportSha256: "f".repeat(64),
      environmentSha256: "1".repeat(64),
      gateNames: ["liveHttp", "liveStatus", "revision", "version"],
    },
    provenance: {
      candidateRcRunId: "1001",
      transitionRunId: "2002",
      transitionPlanSha256: "2".repeat(64),
      certificationRunId: "3003",
    },
    automationBoundaries: {
      deploymentPerformed: false,
      trafficPromotionPerformed: false,
      registryPushPerformed: false,
      gitTagCreated: false,
      githubReleaseCreated: false,
      databaseMutationPerformed: false,
    },
  };
}

async function persistApproval(fixture: Fixture): Promise<void> {
  const approvalPath = join(fixture.approvalDir, "release-approval.json");
  await writeJson(approvalPath, fixture.approval);
  await writeFile(
    join(fixture.approvalDir, "release-approval.sha256"),
    `${sha256(await readFile(approvalPath))}  release-approval.json\n`,
    "utf8",
  );
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "api-whatsapp-publication-"));
  const approvalDir = join(root, "approval");
  const outputDir = join(root, "output");
  const candidatePackagePath = join(root, "candidate-package.json");
  const releaseJsonPath = join(root, "release.json");
  await Promise.all([mkdir(approvalDir, { recursive: true }), mkdir(outputDir, { recursive: true })]);
  const approval = buildApproval();
  const fixture = {
    root,
    approvalDir,
    outputDir,
    candidatePackagePath,
    releaseJsonPath,
    approval,
  };
  await persistApproval(fixture);
  await writeJson(candidatePackagePath, { name: "api-whatsapp", version: approval.candidate.version });
  return fixture;
}

function baseEnvironment(fixture: Fixture, mode: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PUBLICATION_MODE: mode,
    PUBLICATION_APPROVAL_DIR: fixture.approvalDir,
    PUBLICATION_APPROVAL_RUN_ID: approvalRunId,
    PUBLICATION_REPOSITORY: repository,
    PUBLICATION_CI_RUN_ID: ciRunId,
    PUBLICATION_REVISION_REACHABLE: "true",
    PUBLICATION_TAG_EXISTS: "false",
    PUBLICATION_RELEASE_EXISTS: "false",
    PUBLICATION_CANDIDATE_PACKAGE_JSON: fixture.candidatePackagePath,
    PUBLICATION_OUTPUT_DIR: fixture.outputDir,
    PUBLICATION_PLAN_DIR: fixture.outputDir,
    PUBLICATION_TAG_RESOLVED_REVISION: candidateRevision,
    PUBLICATION_RELEASE_JSON: fixture.releaseJsonPath,
  };
}

async function runPublication(
  fixture: Fixture,
  mode: string,
  overrides: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: { ...baseEnvironment(fixture, mode), ...overrides },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const code = await new Promise<number | null>((resolveCode, reject) => {
    child.once("error", reject);
    child.once("close", resolveCode);
  });
  return { code, stdout, stderr };
}

function parseResult(stdout: string): PublicationResult {
  const prefix = "[release-publication] ";
  const lines = stdout.split("\n").filter((line) => line.startsWith(prefix));
  if (lines.length !== 1) {
    throw new Error(`Expected exactly one publication result, received ${lines.length}`);
  }
  return JSON.parse(lines[0].slice(prefix.length)) as PublicationResult;
}

async function expectFailure(
  fixture: Fixture,
  mode: string,
  expectedError: string,
  overrides: NodeJS.ProcessEnv = {},
): Promise<void> {
  const result = await runPublication(fixture, mode, overrides);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("");
  expect(parseResult(result.stdout)).toMatchObject({ published: false, error: expectedError });
}

async function generatePlan(fixture: Fixture): Promise<PublicationResult> {
  const result = await runPublication(fixture, "plan");
  expect(result.code).toBe(0);
  return parseResult(result.stdout);
}

async function writeValidRelease(fixture: Fixture): Promise<void> {
  const tag = `v${fixture.approval.candidate.version}`;
  await writeJson(fixture.releaseJsonPath, {
    id: 12345,
    tag_name: tag,
    name: `apiWhatsApp ${tag}`,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/${repository}/releases/tag/${tag}`,
    assets: [
      { name: "release-approval.json", size: 1024 },
      { name: "release-approval.sha256", size: 96 },
    ],
  });
}

async function cleanup(fixture: Fixture): Promise<void> {
  await rm(fixture.root, { recursive: true, force: true });
}

describe("release publication evidence processor", () => {
  it("inspects checksum-protected final approval and derives a deterministic version tag", async () => {
    const fixture = await createFixture();
    try {
      const result = await runPublication(fixture, "inspect");
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const summary = parseResult(result.stdout);
      expect(summary).toMatchObject({
        validated: true,
        version: "1.2.3",
        revision: candidateRevision,
        tag: "v1.2.3",
        approvalRunId,
      });
      expect(summary.approvalSha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects approval JSON tampering when the checksum was not updated", async () => {
    const fixture = await createFixture();
    try {
      fixture.approval.candidate.version = "1.2.4";
      await writeJson(join(fixture.approvalDir, "release-approval.json"), fixture.approval);
      await expectFailure(fixture, "inspect", "approval_checksum_mismatch");
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects prerelease or build-metadata versions for stable GitHub publication", async () => {
    const fixture = await createFixture();
    try {
      fixture.approval.candidate.version = "1.2.3-rc.1";
      await persistApproval(fixture);
      await expectFailure(fixture, "inspect", "approval_candidate_invalid");
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects final approval evidence containing target URL or API key fields", async () => {
    const fixture = await createFixture();
    try {
      fixture.approval.targetUrl = "https://sensitive.example.test";
      fixture.approval.apiKey = "must-never-publish";
      await persistApproval(fixture);
      const result = await runPublication(fixture, "inspect");
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        published: false,
        error: "approval_sensitive_field_present",
      });
      expect(result.stdout).not.toContain("sensitive.example.test");
      expect(result.stdout).not.toContain("must-never-publish");
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects approval evidence that claims a prior tag or release publication", async () => {
    const fixture = await createFixture();
    try {
      fixture.approval.automationBoundaries.gitTagCreated = true;
      await persistApproval(fixture);
      await expectFailure(fixture, "inspect", "approval_boundaries_invalid");
    } finally {
      await cleanup(fixture);
    }
  });

  it("generates a checksum-protected publication plan and bounded release notes", async () => {
    const fixture = await createFixture();
    try {
      fixture.approval.operatorNote = "private-operator-marker-never-copy";
      await persistApproval(fixture);
      const summary = await generatePlan(fixture);
      const planPath = join(fixture.outputDir, "release-publication-plan.json");
      const checksumPath = join(fixture.outputDir, "release-publication-plan.sha256");
      const notesPath = join(fixture.outputDir, "release-notes.md");
      const plan = JSON.parse(await readFile(planPath, "utf8")) as PublicationPlanFixture;
      const checksum = await readFile(checksumPath, "utf8");
      const notes = await readFile(notesPath, "utf8");

      expect(summary).toMatchObject({
        ready: true,
        version: "1.2.3",
        revision: candidateRevision,
        tag: "v1.2.3",
        approvalRunId,
        ciRunId,
      });
      expect(plan).toMatchObject({
        schemaVersion: 1,
        kind: "api-whatsapp-release-publication-plan",
        ready: true,
        repository,
        tag: { name: "v1.2.3", annotated: true, targetRevision: candidateRevision },
        release: { title: "apiWhatsApp v1.2.3", draft: false, prerelease: false },
      });
      const digest = sha256(await readFile(planPath));
      expect(checksum).toBe(`${digest}  release-publication-plan.json\n`);
      expect(summary.planSha256).toBe(digest);
      expect(notes).toContain(candidateRevision);
      expect(notes).toContain(rollbackRevision);
      expect(notes).not.toContain("private-operator-marker-never-copy");
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects candidate package version mismatch before publication", async () => {
    const fixture = await createFixture();
    try {
      await writeJson(fixture.candidatePackagePath, { version: "1.2.4" });
      await expectFailure(fixture, "plan", "candidate_version_mismatch");
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects an approved revision that is not reachable from main", async () => {
    const fixture = await createFixture();
    try {
      await expectFailure(
        fixture,
        "plan",
        "candidate_revision_not_reachable",
        { PUBLICATION_REVISION_REACHABLE: "false" },
      );
    } finally {
      await cleanup(fixture);
    }
  });

  it("fails closed when the derived version tag already exists", async () => {
    const fixture = await createFixture();
    try {
      await expectFailure(fixture, "plan", "release_tag_exists", { PUBLICATION_TAG_EXISTS: "true" });
    } finally {
      await cleanup(fixture);
    }
  });

  it("fails closed when a GitHub Release already exists for the derived tag", async () => {
    const fixture = await createFixture();
    try {
      await expectFailure(
        fixture,
        "plan",
        "github_release_exists",
        { PUBLICATION_RELEASE_EXISTS: "true" },
      );
    } finally {
      await cleanup(fixture);
    }
  });

  it("records a published tag and GitHub Release only when exact identity and assets match", async () => {
    const fixture = await createFixture();
    try {
      await generatePlan(fixture);
      await writeValidRelease(fixture);
      const result = await runPublication(fixture, "record");
      expect(result.code).toBe(0);
      const summary = parseResult(result.stdout);
      expect(summary).toMatchObject({
        published: true,
        version: "1.2.3",
        revision: candidateRevision,
        tag: "v1.2.3",
      });
      const evidencePath = join(fixture.outputDir, "release-publication.json");
      const checksum = await readFile(join(fixture.outputDir, "release-publication.sha256"), "utf8");
      const evidence = await readFile(evidencePath, "utf8");
      const digest = sha256(Buffer.from(evidence, "utf8"));
      expect(checksum).toBe(`${digest}  release-publication.json\n`);
      expect(summary.evidenceSha256).toBe(digest);
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects a published tag that resolves to a different revision", async () => {
    const fixture = await createFixture();
    try {
      await generatePlan(fixture);
      await writeValidRelease(fixture);
      await expectFailure(
        fixture,
        "record",
        "published_tag_mismatch",
        { PUBLICATION_TAG_RESOLVED_REVISION: "9".repeat(40) },
      );
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects draft or prerelease GitHub publication state", async () => {
    const fixture = await createFixture();
    try {
      await generatePlan(fixture);
      const tag = "v1.2.3";
      await writeJson(fixture.releaseJsonPath, {
        id: 12345,
        tag_name: tag,
        name: `apiWhatsApp ${tag}`,
        draft: true,
        prerelease: false,
        html_url: `https://github.com/${repository}/releases/tag/${tag}`,
        assets: [
          { name: "release-approval.json", size: 1024 },
          { name: "release-approval.sha256", size: 96 },
        ],
      });
      await expectFailure(fixture, "record", "published_release_invalid");
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects a published release missing one of the required approval assets", async () => {
    const fixture = await createFixture();
    try {
      await generatePlan(fixture);
      const tag = "v1.2.3";
      await writeJson(fixture.releaseJsonPath, {
        id: 12345,
        tag_name: tag,
        name: `apiWhatsApp ${tag}`,
        draft: false,
        prerelease: false,
        html_url: `https://github.com/${repository}/releases/tag/${tag}`,
        assets: [{ name: "release-approval.json", size: 1024 }],
      });
      await expectFailure(fixture, "record", "published_release_asset_missing");
    } finally {
      await cleanup(fixture);
    }
  });
});
