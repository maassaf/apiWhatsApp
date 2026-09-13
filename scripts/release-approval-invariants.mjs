import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";

const OUTPUT_MARKER = "[release-approval-invariants] ";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_BASENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const MIGRATION_PATH_PATTERN = /^prisma\/migrations\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/migration\.sql$/;
const MAX_MIGRATIONS = 100_000;
const MAX_OUTBOX_COUNT = 1_000_000_000;
const MAX_OUTBOX_AGE_SECONDS = 86_400;
const MAX_READY_MS = 30_000;
const REQUIRED_CERTIFICATION_GATES = [
  "liveHttp",
  "liveStatus",
  "version",
  "revision",
  "readyHttp",
  "readyStatus",
  "readyDependencies",
  "readyLatency",
  "operationsHttp",
  "outboxPending",
  "outboxDue",
  "outboxWithErrors",
  "outboxOldestAge",
];

class InvariantError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "InvariantError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new InvariantError(code, message);
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envDirectory(name) {
  const value = process.env[name]?.trim();
  if (!value) {
    fail(`${name.toLowerCase()}_missing`, `${name} is required`);
  }
  return resolve(value);
}

async function assertDirectory(path, code) {
  let details;
  try {
    details = await stat(path);
  } catch {
    fail(code, "Evidence directory is missing");
  }
  if (!details.isDirectory()) {
    fail(code, "Evidence path must be a directory");
  }
}

async function readJson(path, code) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    fail(code, "Evidence JSON file is invalid or missing");
  }
}

function validateSafeBasename(value, code, field) {
  if (
    typeof value !== "string" ||
    !SAFE_BASENAME_PATTERN.test(value) ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    basename(value) !== value
  ) {
    fail(code, `${field} must be a safe evidence basename`);
  }
  return value;
}

function validateSha256(value, code, field) {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    fail(code, `${field} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function safeInteger(value, code, field, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(code, `${field} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function boundedNumber(value, code, field, minimum, maximum) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
    fail(code, `${field} must be a finite number between ${minimum} and ${maximum}`);
  }
  return value;
}

function validateAddedMigrations(added, code) {
  if (!Array.isArray(added)) {
    fail(code, "migrations.added must be an array");
  }

  const seen = new Set();
  let previousPath = "";
  for (const entry of added) {
    if (
      !isObject(entry) ||
      typeof entry.path !== "string" ||
      !MIGRATION_PATH_PATTERN.test(entry.path) ||
      typeof entry.sha256 !== "string" ||
      !SHA256_PATTERN.test(entry.sha256)
    ) {
      fail(code, "migrations.added contains an invalid migration entry");
    }
    if (seen.has(entry.path)) {
      fail(code, "migrations.added contains duplicate migration paths");
    }
    if (previousPath && previousPath.localeCompare(entry.path) >= 0) {
      fail(code, "migrations.added must be sorted by migration path");
    }
    seen.add(entry.path);
    previousPath = entry.path;
  }
  return added;
}

async function verifyTransitionInvariants(candidateRoot, transitionRoot) {
  await assertDirectory(candidateRoot, "candidate_bundle_missing");
  await assertDirectory(transitionRoot, "transition_evidence_missing");

  const manifest = await readJson(
    resolve(candidateRoot, "release-manifest.json"),
    "candidate_manifest_invalid",
  );
  const plan = await readJson(
    resolve(transitionRoot, "release-transition-plan.json"),
    "transition_plan_invalid",
  );
  if (
    !isObject(manifest) ||
    !isObject(manifest.image) ||
    !isObject(plan) ||
    !isObject(plan.candidate) ||
    !isObject(plan.rollback) ||
    !isObject(plan.migrations)
  ) {
    fail("transition_invariant_invalid", "Candidate/transition evidence shape is invalid");
  }

  const candidateArchive = validateSafeBasename(
    manifest.image.archive,
    "transition_invariant_invalid",
    "candidate manifest image.archive",
  );
  const plannedCandidateArchive = validateSafeBasename(
    plan.candidate.imageArchive,
    "transition_invariant_invalid",
    "transition candidate.imageArchive",
  );
  if (plannedCandidateArchive !== candidateArchive) {
    fail(
      "transition_candidate_archive_mismatch",
      "Transition candidate image archive does not match the supplied RC manifest",
    );
  }

  validateSafeBasename(
    plan.rollback.imageArchive,
    "transition_invariant_invalid",
    "transition rollback.imageArchive",
  );
  validateSha256(
    plan.rollback.bundleChecksumsSha256,
    "transition_invariant_invalid",
    "transition rollback.bundleChecksumsSha256",
  );

  const rollbackCount = safeInteger(
    plan.migrations.rollbackCount,
    "transition_migration_invariant_invalid",
    "migrations.rollbackCount",
    0,
    MAX_MIGRATIONS,
  );
  const candidateCount = safeInteger(
    plan.migrations.candidateCount,
    "transition_migration_invariant_invalid",
    "migrations.candidateCount",
    0,
    MAX_MIGRATIONS,
  );
  const added = validateAddedMigrations(
    plan.migrations.added,
    "transition_migration_invariant_invalid",
  );

  if (plan.migrations.relationship === "same_schema") {
    if (candidateCount !== rollbackCount || added.length !== 0) {
      fail(
        "transition_migration_invariant_invalid",
        "same_schema requires equal migration counts and no added migrations",
      );
    }
    return;
  }

  if (plan.migrations.relationship === "append_only") {
    if (
      candidateCount <= rollbackCount ||
      added.length !== candidateCount - rollbackCount ||
      plan.migrations.databaseCompatibilityAcknowledged !== true
    ) {
      fail(
        "transition_migration_invariant_invalid",
        "append_only requires a positive count delta, matching added migrations, and compatibility acknowledgement",
      );
    }
    return;
  }

  fail("transition_migration_invariant_invalid", "Unsupported migration relationship");
}

function validateRequiredGates(gates) {
  if (!isObject(gates)) {
    fail("certification_gates_invalid", "certification.gates must be an object");
  }
  for (const gate of REQUIRED_CERTIFICATION_GATES) {
    if (gates[gate] !== true) {
      fail("certification_gates_invalid", `Required certification gate ${gate} is missing or not true`);
    }
  }
  if (Object.values(gates).some((value) => value !== true)) {
    fail("certification_gates_invalid", "Every recorded certification gate must be exactly true");
  }
}

function validateDependencyStatuses(dependencies) {
  if (!isObject(dependencies)) {
    fail("certification_readiness_invariant_invalid", "readiness.dependencies must be an object");
  }
  for (const name of ["postgres", "redis", "rabbitmq", "mediaStorage"]) {
    if (!isObject(dependencies[name]) || dependencies[name].status !== "up") {
      fail(
        "certification_readiness_invariant_invalid",
        `readiness dependency ${name} must report status=up`,
      );
    }
  }
}

function validateOptionalInboxGate(report, gateName, thresholdName, counterName) {
  const threshold = report.thresholds[thresholdName];
  if (threshold === null) {
    if (Object.prototype.hasOwnProperty.call(report.gates, gateName)) {
      fail(
        "certification_inbox_invariant_invalid",
        `${gateName} must not be recorded when ${thresholdName} is disabled`,
      );
    }
    return;
  }

  const validatedThreshold = safeInteger(
    threshold,
    "certification_threshold_invalid",
    `thresholds.${thresholdName}`,
    0,
    MAX_OUTBOX_COUNT,
  );
  if (report.gates[gateName] !== true) {
    fail("certification_gates_invalid", `Required enabled certification gate ${gateName} is not true`);
  }
  if (!isObject(report.operations.inboxResponseSla)) {
    fail(
      "certification_inbox_invariant_invalid",
      "operations.inboxResponseSla must be present when inbox thresholds are enabled",
    );
  }
  const counter = safeInteger(
    report.operations.inboxResponseSla[counterName],
    "certification_inbox_invariant_invalid",
    `operations.inboxResponseSla.${counterName}`,
    0,
    MAX_OUTBOX_COUNT,
  );
  if (counter > validatedThreshold) {
    fail(
      "certification_inbox_invariant_invalid",
      `${counterName} exceeds its recorded certification threshold`,
    );
  }
}

async function verifyCertificationInvariants(certificationRoot) {
  await assertDirectory(certificationRoot, "certification_evidence_missing");
  const report = await readJson(
    resolve(certificationRoot, "certification.json"),
    "certification_report_invalid",
  );
  if (!isObject(report) || report.passed !== true) {
    fail("certification_report_invalid", "Certification report must be a passing object");
  }
  if (Object.prototype.hasOwnProperty.call(report, "error")) {
    fail(
      "certification_error_present",
      "A passing certification report must not contain an error field",
    );
  }

  validateRequiredGates(report.gates);

  if (!isObject(report.readiness)) {
    fail("certification_readiness_invariant_invalid", "readiness must be an object");
  }
  if (report.readiness.httpStatus !== 200 || report.readiness.status !== "ready") {
    fail(
      "certification_readiness_invariant_invalid",
      "Passing certification requires readiness HTTP 200 and status=ready",
    );
  }
  const maxReadyMs = safeInteger(
    report.readiness.maxLatencyMs,
    "certification_readiness_invariant_invalid",
    "readiness.maxLatencyMs",
    1,
    MAX_READY_MS,
  );
  const readyMs = boundedNumber(
    report.readiness.latencyMs,
    "certification_readiness_invariant_invalid",
    "readiness.latencyMs",
    0,
    MAX_READY_MS,
  );
  if (readyMs > maxReadyMs) {
    fail(
      "certification_readiness_invariant_invalid",
      "Readiness latency exceeds the recorded maximum",
    );
  }
  validateDependencyStatuses(report.readiness.dependencies);

  if (!isObject(report.operations) || report.operations.httpStatus !== 200) {
    fail(
      "certification_operations_invariant_invalid",
      "Passing certification requires operations HTTP 200",
    );
  }
  if (!isObject(report.operations.outbox) || !isObject(report.thresholds)) {
    fail(
      "certification_operations_invariant_invalid",
      "Certification outbox source data and thresholds must be present",
    );
  }

  const thresholdSpecs = [
    ["maxOutboxPending", MAX_OUTBOX_COUNT],
    ["maxOutboxDue", MAX_OUTBOX_COUNT],
    ["maxOutboxWithErrors", MAX_OUTBOX_COUNT],
    ["maxOutboxOldestAgeSeconds", MAX_OUTBOX_AGE_SECONDS],
  ];
  const thresholds = {};
  for (const [name, maximum] of thresholdSpecs) {
    thresholds[name] = safeInteger(
      report.thresholds[name],
      "certification_threshold_invalid",
      `thresholds.${name}`,
      0,
      maximum,
    );
  }

  const pending = safeInteger(
    report.operations.outbox.pending,
    "certification_outbox_invariant_invalid",
    "operations.outbox.pending",
    0,
    MAX_OUTBOX_COUNT,
  );
  const due = safeInteger(
    report.operations.outbox.due,
    "certification_outbox_invariant_invalid",
    "operations.outbox.due",
    0,
    MAX_OUTBOX_COUNT,
  );
  const withErrors = safeInteger(
    report.operations.outbox.withErrors,
    "certification_outbox_invariant_invalid",
    "operations.outbox.withErrors",
    0,
    MAX_OUTBOX_COUNT,
  );
  const oldestAge = boundedNumber(
    report.operations.outbox.oldestPendingAgeSeconds,
    "certification_outbox_invariant_invalid",
    "operations.outbox.oldestPendingAgeSeconds",
    0,
    MAX_OUTBOX_AGE_SECONDS,
  );

  if (
    pending > thresholds.maxOutboxPending ||
    due > thresholds.maxOutboxDue ||
    withErrors > thresholds.maxOutboxWithErrors ||
    oldestAge > thresholds.maxOutboxOldestAgeSeconds
  ) {
    fail(
      "certification_outbox_invariant_invalid",
      "Outbox source values contradict the recorded passing thresholds",
    );
  }

  validateOptionalInboxGate(
    report,
    "inboxOverdueUnescalated",
    "maxInboxOverdueUnescalated",
    "overdueUnescalated",
  );
  validateOptionalInboxGate(
    report,
    "inboxEscalatedUnresolved",
    "maxInboxEscalatedUnresolved",
    "escalatedUnresolved",
  );
}

async function main() {
  const candidateRoot = envDirectory("APPROVAL_CANDIDATE_DIR");
  const transitionRoot = envDirectory("APPROVAL_TRANSITION_DIR");
  const certificationRoot = envDirectory("APPROVAL_CERTIFICATION_DIR");
  await verifyTransitionInvariants(candidateRoot, transitionRoot);
  await verifyCertificationInvariants(certificationRoot);
  process.stdout.write(`${OUTPUT_MARKER}${JSON.stringify({ passed: true })}\n`);
}

main().catch((error) => {
  const code = error instanceof InvariantError ? error.code : "release_approval_invariant_failed";
  const message =
    error instanceof InvariantError ? error.message : "Release approval invariant validation failed";
  process.stdout.write(`${OUTPUT_MARKER}${JSON.stringify({ passed: false, error: code, message })}\n`);
  process.exitCode = 1;
});
