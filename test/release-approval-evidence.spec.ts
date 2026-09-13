import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface CandidateIdentity {
  version: string;
  revision: string;
  imageId: string;
  bundleChecksumsSha256: string;
}

interface Fixture {
  root: string;
  candidateDir: string;
  transitionDir: string;
  certificationDir: string;
  outputDir: string;
  candidate: CandidateIdentity;
}

interface ApprovalResult {
  approved: boolean;
  error?: string;
  version?: string;
  revision?: string;
  approvalSha256?: string;
}

interface TransitionPlanFixture {
  schemaVersion: number;
  kind: string;
  ready: boolean;
  generatedAt: string;
  candidate: {
    version: string;
    revision: string;
    imageId: string;
    imageArchive: string;
    bundleChecksumsSha256: string;
  };
  rollback: {
    version: string;
    revision: string;
    imageId: string;
    imageArchive: string;
    bundleChecksumsSha256: string;
  };
  migrations: {
    relationship: string;
    rollbackCount: number;
    candidateCount: number;
    added: unknown[];
    databaseCompatibilityAcknowledged: boolean;
    automaticDatabaseDowngradePerformed: boolean;
    automaticDatabaseDowngradeProvenSafe: boolean;
    rollbackPolicy: string;
  };
  certification: {
    candidate: { expectedVersion: string; expectedRevision: string };
    rollback: { expectedVersion: string; expectedRevision: string };
  };
}

interface CertificationReportFixture {
  [key: string]: unknown;
  environmentClass: string;
  expected: { version: string; revision: string };
  live: {
    httpStatus: number;
    status: string;
    version: string;
    revision: string;
    latencyMs: number;
  };
  readiness: Record<string, unknown>;
  operations: Record<string, unknown>;
  thresholds: Record<string, unknown>;
  gates: Record<string, boolean>;
  passed: boolean;
  checkedAt: string;
}

interface CertificationEnvironmentFixture {
  [key: string]: unknown;
  environmentClass: string;
  environmentName: string;
  commitSha: string;
  runId: string;
  nodeVersion: string;
  expected: { version: string; revision: string | null };
  requireHttps: boolean;
  gates: Record<string, unknown>;
  note: string;
}

interface ApprovalEvidenceFixture {
  schemaVersion: number;
  kind: string;
  approved: boolean;
  candidate: { version: string; revision: string; imageId: string };
  provenance: {
    candidateRcRunId: string;
    transitionRunId: string;
    certificationRunId: string;
  };
  automationBoundaries: Record<string, boolean>;
}

interface CandidateManifestFixture {
  image: { archive: string };
}

const scriptPath = resolve("scripts/release-approval-evidence.mjs");
const candidateRevision = "a".repeat(40);
const rollbackRevision = "b".repeat(40);
const certificationToolingRevision = "c".repeat(40);
const certificationRunId = "3003";

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function createCandidate(directory: string): Promise<CandidateIdentity> {
  await mkdir(directory, { recursive: true });
  const version = "1.2.3";
  const revision = candidateRevision;
  const imageId = `sha256:${sha256("candidate-image-id")}`;
  const imageArchive = `api-whatsapp-${version}-${revision.slice(0, 12)}.docker.tar.gz`;
  const imageBytes = Buffer.from("exact-candidate-image", "utf8");
  await writeFile(join(directory, imageArchive), imageBytes);

  await writeJson(join(directory, "release-manifest.json"), {
    schemaVersion: 1,
    kind: "api-whatsapp-release-candidate-evidence",
    application: { name: "api-whatsapp", version },
    source: {
      repository: "example/api-whatsapp",
      url: "https://github.com/example/api-whatsapp",
      commit: revision,
      shortCommit: revision.slice(0, 12),
      committedAt: "2026-09-13T00:00:00.000Z",
    },
    image: {
      id: imageId,
      archive: imageArchive,
      archiveSha256: sha256(imageBytes),
    },
    promotion: {
      expectedVersion: version,
      expectedRevision: revision,
    },
  });

  const names = [imageArchive, "release-manifest.json"].sort((left, right) =>
    left.localeCompare(right),
  );
  const checksumDocument = `${(
    await Promise.all(
      names.map(async (name) => `${sha256(await readFile(join(directory, name)))}  ${name}`),
    )
  ).join("\n")}\n`;
  await writeFile(join(directory, "checksums.sha256"), checksumDocument, "utf8");

  return {
    version,
    revision,
    imageId,
    bundleChecksumsSha256: sha256(checksumDocument),
  };
}

async function createTransition(
  directory: string,
  candidate: CandidateIdentity,
  mutate?: (plan: TransitionPlanFixture) => void,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  const plan: TransitionPlanFixture = {
    schemaVersion: 1,
    kind: "api-whatsapp-release-transition-evidence",
    ready: true,
    generatedAt: "2026-09-13T00:10:00.000Z",
    candidate: {
      version: candidate.version,
      revision: candidate.revision,
      imageId: candidate.imageId,
      imageArchive: "candidate.docker.tar.gz",
      bundleChecksumsSha256: candidate.bundleChecksumsSha256,
    },
    rollback: {
      version: "1.2.2",
      revision: rollbackRevision,
      imageId: `sha256:${sha256("rollback-image-id")}`,
      imageArchive: "rollback.docker.tar.gz",
      bundleChecksumsSha256: "d".repeat(64),
    },
    migrations: {
      relationship: "same_schema",
      rollbackCount: 21,
      candidateCount: 21,
      added: [],
      databaseCompatibilityAcknowledged: false,
      automaticDatabaseDowngradePerformed: false,
      automaticDatabaseDowngradeProvenSafe: false,
      rollbackPolicy: "application_image_rollback_without_schema_change",
    },
    certification: {
      candidate: {
        expectedVersion: candidate.version,
        expectedRevision: candidate.revision,
      },
      rollback: {
        expectedVersion: "1.2.2",
        expectedRevision: rollbackRevision,
      },
    },
  };
  mutate?.(plan);
  const planPath = join(directory, "release-transition-plan.json");
  await writeJson(planPath, plan);
  await writeFile(
    join(directory, "release-transition-plan.sha256"),
    `${sha256(await readFile(planPath))}  release-transition-plan.json\n`,
    "utf8",
  );
}

async function createCertification(
  directory: string,
  candidate: CandidateIdentity,
  mutateReport?: (report: CertificationReportFixture) => void,
  mutateEnvironment?: (environment: CertificationEnvironmentFixture) => void,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  const report: CertificationReportFixture = {
    environmentClass: "production-like-certification",
    expected: { version: candidate.version, revision: candidate.revision },
    live: {
      httpStatus: 200,
      status: "ok",
      version: candidate.version,
      revision: candidate.revision,
      latencyMs: 12,
    },
    readiness: {
      httpStatus: 200,
      status: "ready",
      latencyMs: 20,
      maxLatencyMs: 3000,
      dependencies: {
        postgres: { status: "up" },
        redis: { status: "up" },
        rabbitmq: { status: "up" },
        mediaStorage: { status: "up", mode: "disabled" },
      },
    },
    operations: {
      httpStatus: 200,
      outbox: { pending: 0, due: 0, withErrors: 0, oldestPendingAgeSeconds: 0 },
    },
    thresholds: {
      maxOutboxPending: 0,
      maxOutboxDue: 0,
      maxOutboxWithErrors: 0,
      maxOutboxOldestAgeSeconds: 60,
    },
    gates: {
      liveHttp: true,
      liveStatus: true,
      version: true,
      revision: true,
      readyHttp: true,
      readyStatus: true,
      readyDependencies: true,
      readyLatency: true,
      operationsHttp: true,
      outboxPending: true,
      outboxDue: true,
      outboxWithErrors: true,
      outboxOldestAge: true,
    },
    passed: true,
    checkedAt: "2026-09-13T00:20:00.000Z",
  };
  mutateReport?.(report);
  await writeJson(join(directory, "certification.json"), report);

  const environment: CertificationEnvironmentFixture = {
    environmentClass: "production-like-certification",
    environmentName: "prod-like-eu",
    commitSha: certificationToolingRevision,
    runId: certificationRunId,
    nodeVersion: "v24.20.0",
    expected: { version: candidate.version, revision: candidate.revision },
    requireHttps: true,
    gates: { maxReadyMs: 3000 },
    note: "Target URL and API key are intentionally excluded from certification artifacts",
  };
  mutateEnvironment?.(environment);
  await writeJson(join(directory, "environment.json"), environment);
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "api-whatsapp-approval-"));
  const candidateDir = join(root, "candidate");
  const transitionDir = join(root, "transition");
  const certificationDir = join(root, "certification");
  const outputDir = join(root, "approval");
  const candidate = await createCandidate(candidateDir);
  await createTransition(transitionDir, candidate);
  await createCertification(certificationDir, candidate);
  return { root, candidateDir, transitionDir, certificationDir, outputDir, candidate };
}

async function runApproval(
  fixture: Fixture,
  overrides: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      APPROVAL_CANDIDATE_DIR: fixture.candidateDir,
      APPROVAL_TRANSITION_DIR: fixture.transitionDir,
      APPROVAL_CERTIFICATION_DIR: fixture.certificationDir,
      APPROVAL_OUTPUT_DIR: fixture.outputDir,
      APPROVAL_CANDIDATE_RC_RUN_ID: "1001",
      APPROVAL_TRANSITION_RUN_ID: "2002",
      APPROVAL_CERTIFICATION_RUN_ID: certificationRunId,
      ...overrides,
    },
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

function parseResult(stdout: string): ApprovalResult {
  const marker = "[release-approval] ";
  const lines = stdout.split("\n").filter((line) => line.startsWith(marker));
  if (lines.length === 0) {
    throw new Error("Release approval result was not emitted");
  }
  return JSON.parse(lines[lines.length - 1].slice(marker.length)) as ApprovalResult;
}

async function cleanup(fixture: Fixture): Promise<void> {
  await rm(fixture.root, { recursive: true, force: true });
}

describe("release approval evidence generator", () => {
  it("approves only when RC, transition and certification identities match exactly", async () => {
    const fixture = await createFixture();
    try {
      const result = await runApproval(fixture);
      const summary = parseResult(result.stdout);
      const evidencePath = join(fixture.outputDir, "release-approval.json");
      const evidence = JSON.parse(
        await readFile(evidencePath, "utf8"),
      ) as ApprovalEvidenceFixture;
      const checksum = await readFile(join(fixture.outputDir, "release-approval.sha256"), "utf8");

      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(summary).toMatchObject({
        approved: true,
        version: fixture.candidate.version,
        revision: fixture.candidate.revision,
      });
      expect(evidence).toMatchObject({
        schemaVersion: 1,
        kind: "api-whatsapp-release-approval-evidence",
        approved: true,
        candidate: {
          version: fixture.candidate.version,
          revision: fixture.candidate.revision,
          imageId: fixture.candidate.imageId,
        },
        provenance: {
          candidateRcRunId: "1001",
          transitionRunId: "2002",
          certificationRunId,
        },
      });
      expect(evidence.automationBoundaries).toEqual({
        deploymentPerformed: false,
        trafficPromotionPerformed: false,
        registryPushPerformed: false,
        gitTagCreated: false,
        githubReleaseCreated: false,
        databaseMutationPerformed: false,
      });
      const digest = sha256(await readFile(evidencePath));
      expect(checksum).toBe(`${digest}  release-approval.json\n`);
      expect(summary.approvalSha256).toBe(digest);
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects a transition candidate revision that differs from the supplied RC bundle", async () => {
    const fixture = await createFixture();
    try {
      await createTransition(fixture.transitionDir, fixture.candidate, (plan) => {
        plan.candidate.revision = "e".repeat(40);
        plan.certification.candidate.expectedRevision = "e".repeat(40);
      });
      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "candidate_transition_identity_mismatch",
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects a transition plan that is not ready", async () => {
    const fixture = await createFixture();
    try {
      await createTransition(fixture.transitionDir, fixture.candidate, (plan) => {
        plan.ready = false;
      });
      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "transition_plan_invalid",
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects a certification whose expected or observed revision differs from the candidate", async () => {
    const fixture = await createFixture();
    try {
      await createCertification(
        fixture.certificationDir,
        fixture.candidate,
        (report) => {
          report.expected.revision = "f".repeat(40);
          report.live.revision = "f".repeat(40);
        },
        (environment) => {
          environment.expected.revision = "f".repeat(40);
        },
      );
      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "certification_identity_mismatch",
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects certification artifacts with any failed gate", async () => {
    const fixture = await createFixture();
    try {
      await createCertification(fixture.certificationDir, fixture.candidate, (report) => {
        report.gates.outboxPending = false;
      });
      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "certification_gates_failed",
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects a tampered transition plan whose checksum no longer matches", async () => {
    const fixture = await createFixture();
    try {
      const planPath = join(fixture.transitionDir, "release-transition-plan.json");
      const plan = JSON.parse(await readFile(planPath, "utf8")) as TransitionPlanFixture;
      plan.generatedAt = "2026-09-13T01:00:00.000Z";
      await writeJson(planPath, plan);

      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "transition_checksum_mismatch",
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects a tampered candidate archive covered by the RC checksum document", async () => {
    const fixture = await createFixture();
    try {
      const manifest = JSON.parse(
        await readFile(join(fixture.candidateDir, "release-manifest.json"), "utf8"),
      ) as CandidateManifestFixture;
      await writeFile(join(fixture.candidateDir, manifest.image.archive), "tampered-image", "utf8");

      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "candidate_checksum_mismatch",
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it("requires certification execution metadata to carry explicit exact identity and HTTPS", async () => {
    const fixture = await createFixture();
    try {
      await createCertification(
        fixture.certificationDir,
        fixture.candidate,
        undefined,
        (environment) => {
          environment.expected.version = "package.json";
          environment.expected.revision = null;
          environment.requireHttps = false;
        },
      );
      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "certification_environment_invalid",
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it("rejects certification evidence that unexpectedly contains a target URL or API key field", async () => {
    const fixture = await createFixture();
    try {
      await createCertification(fixture.certificationDir, fixture.candidate, (report) => {
        report.targetUrl = "https://sensitive.example.test";
        report.apiKey = "must-never-be-copied";
      });
      const result = await runApproval(fixture);
      expect(result.code).toBe(1);
      expect(parseResult(result.stdout)).toMatchObject({
        approved: false,
        error: "certification_sensitive_field_present",
      });
      expect(result.stdout).not.toContain("sensitive.example.test");
      expect(result.stdout).not.toContain("must-never-be-copied");
    } finally {
      await cleanup(fixture);
    }
  });

  it("does not copy unrelated certification notes or environment names into final evidence", async () => {
    const fixture = await createFixture();
    try {
      const marker = "private-operator-note-never-copy";
      await createCertification(
        fixture.certificationDir,
        fixture.candidate,
        (report) => {
          report.operatorNote = marker;
        },
        (environment) => {
          environment.environmentName = "sensitive-environment-label";
        },
      );
      const result = await runApproval(fixture);
      expect(result.code).toBe(0);
      const evidence = await readFile(join(fixture.outputDir, "release-approval.json"), "utf8");
      expect(evidence).not.toContain(marker);
      expect(evidence).not.toContain("sensitive-environment-label");
    } finally {
      await cleanup(fixture);
    }
  });
});
