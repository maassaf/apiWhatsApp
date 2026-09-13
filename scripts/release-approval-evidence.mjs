import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";

const OUTPUT_MARKER = "[release-approval] ";
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;
const SAFE_BASENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const FORBIDDEN_EVIDENCE_KEYS = new Set([
  "targeturl",
  "baseurl",
  "certificationbaseurl",
  "apikey",
  "certificationapikey",
  "authorization",
  "xapikey",
  "messageid",
  "customerid",
  "payload",
]);

class ApprovalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new ApprovalError(code, message);
}

function envValue(name, { required = true } = {}) {
  const value = process.env[name]?.trim() ?? "";
  if (required && value.length === 0) {
    fail(`${name.toLowerCase()}_missing`, `${name} is required`);
  }
  return value;
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value, code, field) {
  if (typeof value !== "string" || value.length === 0) {
    fail(code, `${field} must be a non-empty string`);
  }
  return value;
}

function validateSha256(value, code, field) {
  const text = requiredString(value, code, field);
  if (!SHA256_PATTERN.test(text)) {
    fail(code, `${field} must be a lowercase SHA-256 digest`);
  }
  return text;
}

function validateGitSha(value, code, field) {
  const text = requiredString(value, code, field);
  if (!GIT_SHA_PATTERN.test(text)) {
    fail(code, `${field} must be a full lowercase 40-character Git SHA`);
  }
  return text;
}

function validateVersion(value, code, field) {
  const text = requiredString(value, code, field);
  if (!VERSION_PATTERN.test(text)) {
    fail(code, `${field} must be a semantic application version`);
  }
  return text;
}

function validateImageId(value, code, field) {
  const text = requiredString(value, code, field);
  if (!IMAGE_ID_PATTERN.test(text)) {
    fail(code, `${field} must be a Docker sha256 image ID`);
  }
  return text;
}

function validateSafeBasename(value, code, field) {
  const text = requiredString(value, code, field);
  if (
    !SAFE_BASENAME_PATTERN.test(text) ||
    text === "." ||
    text === ".." ||
    text.includes("/") ||
    text.includes("\\") ||
    basename(text) !== text
  ) {
    fail(code, `${field} must be a safe evidence basename`);
  }
  return text;
}

function positiveRunId(name) {
  const value = envValue(name);
  if (!/^[1-9]\d*$/.test(value)) {
    fail(`${name.toLowerCase()}_invalid`, `${name} must be a positive workflow run ID`);
  }
  return value;
}

function childPath(root, name, code) {
  const absoluteRoot = resolve(root);
  const candidate = resolve(absoluteRoot, name);
  const rel = relative(absoluteRoot, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    fail(code, "Evidence file escaped its directory");
  }
  return candidate;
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

async function assertRegularNonEmptyFile(path, code) {
  let details;
  try {
    details = await stat(path);
  } catch {
    fail(code, "Required evidence file is missing");
  }
  if (!details.isFile() || details.size <= 0) {
    fail(code, "Required evidence file must be a non-empty regular file");
  }
  return details;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function sha256File(path) {
  return sha256(await readFile(path));
}

async function readJson(path, code) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    fail(code, "Evidence JSON file is invalid");
  }
}

function assertNoForbiddenEvidenceFields(value, code) {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    if (!isObject(current)) {
      continue;
    }
    for (const [key, child] of Object.entries(current)) {
      const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (FORBIDDEN_EVIDENCE_KEYS.has(normalized)) {
        fail(code, `Evidence contains forbidden sensitive field ${key}`);
      }
      stack.push(child);
    }
  }
}

async function parseCandidateChecksums(root) {
  const path = resolve(root, "checksums.sha256");
  await assertRegularNonEmptyFile(path, "candidate_checksums_missing");
  const raw = await readFile(path, "utf8");
  if (!raw.endsWith("\n")) {
    fail("candidate_checksums_invalid", "Candidate checksum document must end with a newline");
  }
  const lines = raw.slice(0, -1).split("\n");
  if (lines.length === 0 || lines.some((line) => line.length === 0)) {
    fail("candidate_checksums_invalid", "Candidate checksum document contains empty entries");
  }

  const entries = [];
  const seen = new Set();
  for (const line of lines) {
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._-]{0,255})$/.exec(line);
    if (!match) {
      fail("candidate_checksums_invalid", "Candidate checksum document contains a malformed entry");
    }
    const [, digest, name] = match;
    validateSafeBasename(name, "candidate_checksums_invalid", "checksums.sha256 entry");
    if (seen.has(name)) {
      fail("candidate_checksums_invalid", "Candidate checksum document contains duplicate file names");
    }
    seen.add(name);
    entries.push({ name, sha256: digest });
  }

  const sorted = entries.map((entry) => entry.name).slice().sort((a, b) => a.localeCompare(b));
  if (entries.some((entry, index) => entry.name !== sorted[index])) {
    fail("candidate_checksums_invalid", "Candidate checksum entries must be sorted by file name");
  }

  for (const entry of entries) {
    const filePath = childPath(root, entry.name, "candidate_checksum_path_invalid");
    await assertRegularNonEmptyFile(filePath, "candidate_checksum_file_missing");
    if ((await sha256File(filePath)) !== entry.sha256) {
      fail("candidate_checksum_mismatch", `Candidate checksum mismatch for ${entry.name}`);
    }
  }

  return { raw, byName: new Map(entries.map((entry) => [entry.name, entry.sha256])) };
}

async function verifyCandidate(root) {
  await assertDirectory(root, "candidate_bundle_missing");
  const checksums = await parseCandidateChecksums(root);
  if (!checksums.byName.has("release-manifest.json")) {
    fail("candidate_manifest_uncovered", "release-manifest.json is not covered by candidate checksums");
  }

  const manifest = await readJson(resolve(root, "release-manifest.json"), "candidate_manifest_invalid");
  if (
    !isObject(manifest) ||
    manifest.schemaVersion !== 1 ||
    manifest.kind !== "api-whatsapp-release-candidate-evidence" ||
    !isObject(manifest.application) ||
    manifest.application.name !== "api-whatsapp" ||
    !isObject(manifest.source) ||
    !isObject(manifest.image) ||
    !isObject(manifest.promotion)
  ) {
    fail("candidate_manifest_invalid", "Candidate release manifest identity is invalid");
  }

  const version = validateVersion(manifest.application.version, "candidate_manifest_invalid", "application.version");
  const revision = validateGitSha(manifest.source.commit, "candidate_manifest_invalid", "source.commit");
  const imageId = validateImageId(manifest.image.id, "candidate_manifest_invalid", "image.id");
  const imageArchive = validateSafeBasename(
    manifest.image.archive,
    "candidate_manifest_invalid",
    "image.archive",
  );
  const archiveSha256 = validateSha256(
    manifest.image.archiveSha256,
    "candidate_manifest_invalid",
    "image.archiveSha256",
  );

  if (
    manifest.promotion.expectedVersion !== version ||
    manifest.promotion.expectedRevision !== revision
  ) {
    fail("candidate_manifest_invalid", "Candidate promotion identity does not match source identity");
  }
  if (!checksums.byName.has(imageArchive)) {
    fail("candidate_image_uncovered", "Candidate image archive is not covered by checksums");
  }
  const actualArchiveSha = await sha256File(
    childPath(root, imageArchive, "candidate_image_path_invalid"),
  );
  if (actualArchiveSha !== archiveSha256 || checksums.byName.get(imageArchive) !== archiveSha256) {
    fail("candidate_image_mismatch", "Candidate image archive digest does not match its manifest");
  }

  return {
    version,
    revision,
    imageId,
    bundleChecksumsSha256: sha256(checksums.raw),
  };
}

async function verifyTransition(root, candidate) {
  await assertDirectory(root, "transition_evidence_missing");
  const planPath = resolve(root, "release-transition-plan.json");
  const checksumPath = resolve(root, "release-transition-plan.sha256");
  await assertRegularNonEmptyFile(planPath, "transition_plan_missing");
  await assertRegularNonEmptyFile(checksumPath, "transition_checksum_missing");

  const checksumRaw = await readFile(checksumPath, "utf8");
  const match = /^([0-9a-f]{64})  release-transition-plan\.json\n$/.exec(checksumRaw);
  if (!match) {
    fail("transition_checksum_invalid", "Transition checksum document is malformed");
  }
  const planSha256 = await sha256File(planPath);
  if (match[1] !== planSha256) {
    fail("transition_checksum_mismatch", "Transition plan checksum does not match");
  }

  const plan = await readJson(planPath, "transition_plan_invalid");
  if (
    !isObject(plan) ||
    plan.schemaVersion !== 1 ||
    plan.kind !== "api-whatsapp-release-transition-evidence" ||
    plan.ready !== true ||
    !isObject(plan.candidate) ||
    !isObject(plan.rollback) ||
    !isObject(plan.migrations) ||
    !isObject(plan.certification) ||
    !isObject(plan.certification.candidate)
  ) {
    fail("transition_plan_invalid", "Transition plan is not a ready supported evidence document");
  }

  const candidateVersion = validateVersion(
    plan.candidate.version,
    "transition_plan_invalid",
    "candidate.version",
  );
  const candidateRevision = validateGitSha(
    plan.candidate.revision,
    "transition_plan_invalid",
    "candidate.revision",
  );
  const candidateImageId = validateImageId(
    plan.candidate.imageId,
    "transition_plan_invalid",
    "candidate.imageId",
  );
  const candidateBundleSha = validateSha256(
    plan.candidate.bundleChecksumsSha256,
    "transition_plan_invalid",
    "candidate.bundleChecksumsSha256",
  );
  if (
    candidateVersion !== candidate.version ||
    candidateRevision !== candidate.revision ||
    candidateImageId !== candidate.imageId ||
    candidateBundleSha !== candidate.bundleChecksumsSha256
  ) {
    fail("candidate_transition_identity_mismatch", "Transition candidate does not match the supplied RC bundle");
  }
  if (
    plan.certification.candidate.expectedVersion !== candidate.version ||
    plan.certification.candidate.expectedRevision !== candidate.revision
  ) {
    fail("transition_certification_identity_mismatch", "Transition certification identity does not match the candidate");
  }

  const rollback = {
    version: validateVersion(plan.rollback.version, "transition_plan_invalid", "rollback.version"),
    revision: validateGitSha(plan.rollback.revision, "transition_plan_invalid", "rollback.revision"),
    imageId: validateImageId(plan.rollback.imageId, "transition_plan_invalid", "rollback.imageId"),
  };
  if (rollback.revision === candidate.revision) {
    fail("transition_plan_invalid", "Candidate and rollback revisions must be distinct");
  }

  const relationship = requiredString(
    plan.migrations.relationship,
    "transition_plan_invalid",
    "migrations.relationship",
  );
  const rollbackPolicy = requiredString(
    plan.migrations.rollbackPolicy,
    "transition_plan_invalid",
    "migrations.rollbackPolicy",
  );
  if (
    plan.migrations.automaticDatabaseDowngradePerformed !== false ||
    plan.migrations.automaticDatabaseDowngradeProvenSafe !== false
  ) {
    fail("transition_plan_invalid", "Transition plan must not claim an automatic database downgrade");
  }

  if (relationship === "same_schema") {
    if (rollbackPolicy !== "application_image_rollback_without_schema_change") {
      fail("transition_plan_invalid", "Same-schema transition has an invalid rollback policy");
    }
  } else if (relationship === "append_only") {
    if (
      plan.migrations.databaseCompatibilityAcknowledged !== true ||
      rollbackPolicy !== "application_image_rollback_requires_verified_database_backward_compatibility"
    ) {
      fail("transition_plan_invalid", "Append-only transition is missing compatibility acknowledgement or policy");
    }
  } else {
    fail("transition_plan_invalid", "Transition migration relationship is unsupported");
  }

  return {
    planSha256,
    relationship,
    rollbackPolicy,
    databaseCompatibilityAcknowledged: plan.migrations.databaseCompatibilityAcknowledged === true,
    rollback,
  };
}

async function verifyCertification(root, candidate, certificationRunId) {
  await assertDirectory(root, "certification_evidence_missing");
  const reportPath = resolve(root, "certification.json");
  const environmentPath = resolve(root, "environment.json");
  await assertRegularNonEmptyFile(reportPath, "certification_report_missing");
  await assertRegularNonEmptyFile(environmentPath, "certification_environment_missing");

  const report = await readJson(reportPath, "certification_report_invalid");
  const environment = await readJson(environmentPath, "certification_environment_invalid");
  assertNoForbiddenEvidenceFields(report, "certification_sensitive_field_present");
  assertNoForbiddenEvidenceFields(environment, "certification_sensitive_field_present");

  if (
    !isObject(report) ||
    report.environmentClass !== "production-like-certification" ||
    report.passed !== true ||
    isObject(report.error) ||
    !isObject(report.expected) ||
    !isObject(report.live) ||
    !isObject(report.gates)
  ) {
    fail("certification_report_invalid", "Certification report is not a successful supported document");
  }
  if (Object.keys(report.gates).length === 0 || Object.values(report.gates).some((value) => value !== true)) {
    fail("certification_gates_failed", "Certification report contains a failed or malformed gate");
  }
  if (
    report.expected.version !== candidate.version ||
    report.expected.revision !== candidate.revision ||
    report.live.httpStatus !== 200 ||
    report.live.status !== "ok" ||
    report.live.version !== candidate.version ||
    report.live.revision !== candidate.revision
  ) {
    fail("certification_identity_mismatch", "Certification expected/observed identity does not match the candidate");
  }
  validateGitSha(report.expected.revision, "certification_identity_mismatch", "expected.revision");

  if (
    !isObject(environment) ||
    environment.environmentClass !== "production-like-certification" ||
    String(environment.runId ?? "") !== certificationRunId ||
    environment.expected?.version !== candidate.version ||
    environment.expected?.revision !== candidate.revision ||
    environment.requireHttps !== true
  ) {
    fail("certification_environment_invalid", "Certification execution metadata does not match the exact candidate/run");
  }
  validateGitSha(environment.commitSha, "certification_environment_invalid", "commitSha");

  const checkedAt = requiredString(report.checkedAt, "certification_report_invalid", "checkedAt");
  if (Number.isNaN(Date.parse(checkedAt))) {
    fail("certification_report_invalid", "Certification checkedAt must be a valid timestamp");
  }

  return {
    checkedAt,
    reportSha256: await sha256File(reportPath),
    environmentSha256: await sha256File(environmentPath),
    gateNames: Object.keys(report.gates).sort((a, b) => a.localeCompare(b)),
  };
}

async function writeApproval(outputDir, approval) {
  await mkdir(outputDir, { recursive: true });
  const evidencePath = resolve(outputDir, "release-approval.json");
  await writeFile(evidencePath, `${JSON.stringify(approval, null, 2)}\n`, "utf8");
  const digest = await sha256File(evidencePath);
  const checksumPath = resolve(outputDir, "release-approval.sha256");
  await writeFile(checksumPath, `${digest}  release-approval.json\n`, "utf8");
  return { digest };
}

async function main() {
  const candidateDir = resolve(envValue("APPROVAL_CANDIDATE_DIR"));
  const transitionDir = resolve(envValue("APPROVAL_TRANSITION_DIR"));
  const certificationDir = resolve(envValue("APPROVAL_CERTIFICATION_DIR"));
  const outputDir = resolve(
    envValue("APPROVAL_OUTPUT_DIR", { required: false }) || "release-approval-artifacts",
  );
  const candidateRcRunId = positiveRunId("APPROVAL_CANDIDATE_RC_RUN_ID");
  const transitionRunId = positiveRunId("APPROVAL_TRANSITION_RUN_ID");
  const certificationRunId = positiveRunId("APPROVAL_CERTIFICATION_RUN_ID");

  const directories = new Set([candidateDir, transitionDir, certificationDir, outputDir]);
  if (directories.size !== 4) {
    fail("approval_directories_not_distinct", "Approval input/output directories must be distinct");
  }
  if (new Set([candidateRcRunId, transitionRunId, certificationRunId]).size !== 3) {
    fail("approval_run_ids_not_distinct", "Approval workflow run IDs must be distinct");
  }

  const candidate = await verifyCandidate(candidateDir);
  const transition = await verifyTransition(transitionDir, candidate);
  const certification = await verifyCertification(
    certificationDir,
    candidate,
    certificationRunId,
  );

  const approval = {
    schemaVersion: 1,
    kind: "api-whatsapp-release-approval-evidence",
    approved: true,
    generatedAt: new Date().toISOString(),
    candidate: {
      version: candidate.version,
      revision: candidate.revision,
      imageId: candidate.imageId,
      bundleChecksumsSha256: candidate.bundleChecksumsSha256,
    },
    rollback: {
      version: transition.rollback.version,
      revision: transition.rollback.revision,
      imageId: transition.rollback.imageId,
      migrationRelationship: transition.relationship,
      rollbackPolicy: transition.rollbackPolicy,
      databaseCompatibilityAcknowledged: transition.databaseCompatibilityAcknowledged,
      automaticDatabaseDowngradePerformed: false,
      automaticDatabaseDowngradeProvenSafe: false,
    },
    certification: {
      passed: true,
      checkedAt: certification.checkedAt,
      reportSha256: certification.reportSha256,
      environmentSha256: certification.environmentSha256,
      gateNames: certification.gateNames,
    },
    provenance: {
      candidateRcRunId,
      transitionRunId,
      transitionPlanSha256: transition.planSha256,
      certificationRunId,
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

  const written = await writeApproval(outputDir, approval);
  process.stdout.write(
    `${OUTPUT_MARKER}${JSON.stringify({
      approved: true,
      version: candidate.version,
      revision: candidate.revision,
      rollbackRevision: transition.rollback.revision,
      migrationRelationship: transition.relationship,
      approvalSha256: written.digest,
    })}\n`,
  );
}

main().catch((error) => {
  const code = error instanceof ApprovalError ? error.code : "release_approval_failed";
  const message =
    error instanceof ApprovalError ? error.message : "Release approval evidence generation failed";
  process.stdout.write(`${OUTPUT_MARKER}${JSON.stringify({ approved: false, error: code, message })}\n`);
  process.exitCode = 1;
});
