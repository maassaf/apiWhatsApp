import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

interface TransitionPlanFixture {
  candidate: { imageArchive: string };
  rollback: { imageArchive: string; bundleChecksumsSha256: string };
  migrations: {
    relationship: string;
    rollbackCount: number;
    candidateCount: number;
    added: Array<{ path: string; sha256: string }>;
    databaseCompatibilityAcknowledged: boolean;
  };
}

interface CertificationReportFixture {
  [key: string]: unknown;
  passed: boolean;
  gates: Record<string, boolean>;
  readiness: {
    httpStatus: number;
    status: string;
    latencyMs: number;
    maxLatencyMs: number;
    dependencies: Record<string, { status: string }>;
  };
  operations: {
    httpStatus: number;
    outbox: {
      pending: number;
      due: number;
      withErrors: number;
      oldestPendingAgeSeconds: number;
    };
    inboxResponseSla: {
      overdueUnescalated: number;
      escalatedUnresolved: number;
    };
  };
  thresholds: {
    maxOutboxPending: number;
    maxOutboxDue: number;
    maxOutboxWithErrors: number;
    maxOutboxOldestAgeSeconds: number;
    maxInboxOverdueUnescalated: number | null;
    maxInboxEscalatedUnresolved: number | null;
  };
}

interface Fixture {
  root: string;
  candidateDir: string;
  transitionDir: string;
  certificationDir: string;
  plan: TransitionPlanFixture;
  report: CertificationReportFixture;
}

interface InvariantResult {
  passed: boolean;
  error?: string;
}

const scriptPath = resolve("scripts/release-approval-invariants.mjs");
const migrationSha = "a".repeat(64);
const rollbackBundleSha = "b".repeat(64);
const coreGates: Record<string, boolean> = {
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
};

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "api-whatsapp-approval-invariants-"));
  const candidateDir = join(root, "candidate");
  const transitionDir = join(root, "transition");
  const certificationDir = join(root, "certification");
  await Promise.all([
    mkdir(candidateDir, { recursive: true }),
    mkdir(transitionDir, { recursive: true }),
    mkdir(certificationDir, { recursive: true }),
  ]);

  await writeJson(join(candidateDir, "release-manifest.json"), {
    image: { archive: "candidate.docker.tar.gz" },
  });

  const plan: TransitionPlanFixture = {
    candidate: { imageArchive: "candidate.docker.tar.gz" },
    rollback: {
      imageArchive: "rollback.docker.tar.gz",
      bundleChecksumsSha256: rollbackBundleSha,
    },
    migrations: {
      relationship: "same_schema",
      rollbackCount: 21,
      candidateCount: 21,
      added: [],
      databaseCompatibilityAcknowledged: false,
    },
  };
  await writeJson(join(transitionDir, "release-transition-plan.json"), plan);

  const report: CertificationReportFixture = {
    passed: true,
    gates: { ...coreGates },
    readiness: {
      httpStatus: 200,
      status: "ready",
      latencyMs: 120,
      maxLatencyMs: 3000,
      dependencies: {
        postgres: { status: "up" },
        redis: { status: "up" },
        rabbitmq: { status: "up" },
        mediaStorage: { status: "up" },
      },
    },
    operations: {
      httpStatus: 200,
      outbox: {
        pending: 0,
        due: 0,
        withErrors: 0,
        oldestPendingAgeSeconds: 0,
      },
      inboxResponseSla: {
        overdueUnescalated: 0,
        escalatedUnresolved: 0,
      },
    },
    thresholds: {
      maxOutboxPending: 0,
      maxOutboxDue: 0,
      maxOutboxWithErrors: 0,
      maxOutboxOldestAgeSeconds: 60,
      maxInboxOverdueUnescalated: null,
      maxInboxEscalatedUnresolved: null,
    },
  };
  await writeJson(join(certificationDir, "certification.json"), report);

  return { root, candidateDir, transitionDir, certificationDir, plan, report };
}

async function persist(fixture: Fixture): Promise<void> {
  await Promise.all([
    writeJson(join(fixture.transitionDir, "release-transition-plan.json"), fixture.plan),
    writeJson(join(fixture.certificationDir, "certification.json"), fixture.report),
  ]);
}

async function runInvariants(
  fixture: Fixture,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      APPROVAL_CANDIDATE_DIR: fixture.candidateDir,
      APPROVAL_TRANSITION_DIR: fixture.transitionDir,
      APPROVAL_CERTIFICATION_DIR: fixture.certificationDir,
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

function parseResult(stdout: string): InvariantResult {
  const marker = "[release-approval-invariants] ";
  const line = stdout
    .split("\n")
    .filter((value) => value.startsWith(marker))
    .at(-1);
  if (!line) {
    throw new Error("Invariant result was not emitted");
  }
  return JSON.parse(line.slice(marker.length)) as InvariantResult;
}

async function expectFailure(
  fixture: Fixture,
  expectedError: string,
): Promise<void> {
  await persist(fixture);
  const result = await runInvariants(fixture);
  expect(result.code).toBe(1);
  expect(result.stderr).toBe("");
  expect(parseResult(result.stdout)).toMatchObject({ passed: false, error: expectedError });
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("release approval source invariant validation", () => {
  it("accepts internally consistent transition and certification evidence", async () => {
    const fixture = await createFixture();
    try {
      const result = await runInvariants(fixture);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(parseResult(result.stdout)).toEqual({ passed: true });
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects a passing certification that still contains an error field", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.error = "should-not-exist";
      await expectFailure(fixture, "certification_error_present");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects a missing required certification gate", async () => {
    const fixture = await createFixture();
    try {
      delete fixture.report.gates.readyDependencies;
      await expectFailure(fixture, "certification_gates_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects any additional certification gate that is not exactly true", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.gates.futureGate = false;
      await expectFailure(fixture, "certification_gates_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects readiness dependency source data that contradicts green gates", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.readiness.dependencies.redis.status = "down";
      await expectFailure(fixture, "certification_readiness_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects readiness latency above the recorded maximum", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.readiness.latencyMs = 3001;
      fixture.report.readiness.maxLatencyMs = 3000;
      await expectFailure(fixture, "certification_readiness_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects operations source data with a non-200 HTTP status", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.operations.httpStatus = 503;
      await expectFailure(fixture, "certification_operations_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects negative or malformed certification thresholds", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.thresholds.maxOutboxPending = -1;
      await expectFailure(fixture, "certification_threshold_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects outbox source values that exceed passing thresholds", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.operations.outbox.pending = 1;
      fixture.report.thresholds.maxOutboxPending = 0;
      await expectFailure(fixture, "certification_outbox_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects an enabled inbox SLA threshold without a matching passing gate", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.thresholds.maxInboxOverdueUnescalated = 0;
      await expectFailure(fixture, "certification_gates_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("accepts enabled inbox SLA thresholds only when source counters and gates agree", async () => {
    const fixture = await createFixture();
    try {
      fixture.report.thresholds.maxInboxOverdueUnescalated = 2;
      fixture.report.thresholds.maxInboxEscalatedUnresolved = 1;
      fixture.report.operations.inboxResponseSla.overdueUnescalated = 2;
      fixture.report.operations.inboxResponseSla.escalatedUnresolved = 1;
      fixture.report.gates.inboxOverdueUnescalated = true;
      fixture.report.gates.inboxEscalatedUnresolved = true;
      await persist(fixture);
      const result = await runInvariants(fixture);
      expect(result.code).toBe(0);
      expect(parseResult(result.stdout)).toEqual({ passed: true });
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects same_schema transition evidence with unequal migration counts", async () => {
    const fixture = await createFixture();
    try {
      fixture.plan.migrations.candidateCount = 22;
      await expectFailure(fixture, "transition_migration_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects append_only transition evidence when added migrations do not match the count delta", async () => {
    const fixture = await createFixture();
    try {
      fixture.plan.migrations.relationship = "append_only";
      fixture.plan.migrations.candidateCount = 23;
      fixture.plan.migrations.databaseCompatibilityAcknowledged = true;
      fixture.plan.migrations.added = [
        {
          path: "prisma/migrations/20260913_add_one/migration.sql",
          sha256: migrationSha,
        },
      ];
      await expectFailure(fixture, "transition_migration_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects append_only transition evidence with an unsafe added migration path", async () => {
    const fixture = await createFixture();
    try {
      fixture.plan.migrations.relationship = "append_only";
      fixture.plan.migrations.candidateCount = 22;
      fixture.plan.migrations.databaseCompatibilityAcknowledged = true;
      fixture.plan.migrations.added = [
        { path: "../migration.sql", sha256: migrationSha },
      ];
      await expectFailure(fixture, "transition_migration_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects a transition candidate image archive that differs from the supplied RC manifest", async () => {
    const fixture = await createFixture();
    try {
      fixture.plan.candidate.imageArchive = "different-candidate.docker.tar.gz";
      await expectFailure(fixture, "transition_candidate_archive_mismatch");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });

  it("rejects malformed rollback archive or bundle checksum identity", async () => {
    const fixture = await createFixture();
    try {
      fixture.plan.rollback.bundleChecksumsSha256 = "not-a-digest";
      await expectFailure(fixture, "transition_invariant_invalid");
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
});
