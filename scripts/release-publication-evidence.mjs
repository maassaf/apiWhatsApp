import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const OUTPUT_MARKER = "[release-publication] ";
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const IMAGE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REQUIRED_BOUNDARIES = [
  "deploymentPerformed",
  "trafficPromotionPerformed",
  "registryPushPerformed",
  "gitTagCreated",
  "githubReleaseCreated",
  "databaseMutationPerformed",
];
const FORBIDDEN_KEYS = new Set([
  "targeturl",
  "baseurl",
  "apikey",
  "authorization",
  "xapikey",
  "messageid",
  "customerid",
  "payload",
]);

class PublicationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PublicationError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new PublicationError(code, message);
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envValue(name, { required = true } = {}) {
  const value = process.env[name]?.trim() ?? "";
  if (required && value.length === 0) {
    fail(`${name.toLowerCase()}_missing`, `${name} is required`);
  }
  return value;
}

function requiredString(value, code, field) {
  if (typeof value !== "string" || value.length === 0) {
    fail(code, `${field} must be a non-empty string`);
  }
  return value;
}

function stableVersion(value, code, field) {
  const text = requiredString(value, code, field);
  if (!VERSION_PATTERN.test(text)) {
    fail(code, `${field} must be a stable x.y.z semantic version`);
  }
  return text;
}

function revision(value, code, field) {
  const text = requiredString(value, code, field);
  if (!REVISION_PATTERN.test(text)) {
    fail(code, `${field} must be a full lowercase 40-character Git SHA`);
  }
  return text;
}

function sha256Digest(value, code, field) {
  const text = requiredString(value, code, field);
  if (!SHA256_PATTERN.test(text)) {
    fail(code, `${field} must be a lowercase SHA-256 digest`);
  }
  return text;
}

function imageId(value, code, field) {
  const text = requiredString(value, code, field);
  if (!IMAGE_ID_PATTERN.test(text)) {
    fail(code, `${field} must be a Docker sha256 image ID`);
  }
  return text;
}

function positiveRunId(value, code, field) {
  const text = requiredString(String(value ?? ""), code, field);
  if (!/^[1-9]\d*$/.test(text)) {
    fail(code, `${field} must be a positive workflow run ID`);
  }
  return text;
}

function booleanEnv(name) {
  const value = envValue(name);
  if (value !== "true" && value !== "false") {
    fail(`${name.toLowerCase()}_invalid`, `${name} must be true or false`);
  }
  return value === "true";
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function sha256File(path) {
  return sha256(await readFile(path));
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
}

async function readJson(path, code) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    fail(code, "JSON evidence is invalid or missing");
  }
}

function assertNoForbiddenFields(value, code) {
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
      if (FORBIDDEN_KEYS.has(normalized)) {
        fail(code, `Evidence contains forbidden sensitive field ${key}`);
      }
      stack.push(child);
    }
  }
}

function validateRepository(value) {
  const repository = requiredString(value, "repository_invalid", "repository");
  if (!REPOSITORY_PATTERN.test(repository) || repository.includes("..")) {
    fail("repository_invalid", "repository must be an owner/name identifier");
  }
  return repository;
}

function validateApprovalBoundaries(boundaries) {
  if (!isObject(boundaries)) {
    fail("approval_boundaries_invalid", "approval automationBoundaries must be an object");
  }
  for (const name of REQUIRED_BOUNDARIES) {
    if (boundaries[name] !== false) {
      fail("approval_boundaries_invalid", `${name} must be false before publication`);
    }
  }
  if (Object.values(boundaries).some((value) => value !== false)) {
    fail("approval_boundaries_invalid", "Every recorded pre-publication automation boundary must be false");
  }
}

function validateGateNames(value) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== "string" || !/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(entry))
  ) {
    fail("approval_certification_invalid", "certification.gateNames must be a non-empty bounded string array");
  }
  const unique = new Set(value);
  if (unique.size !== value.length) {
    fail("approval_certification_invalid", "certification.gateNames must be unique");
  }
  return [...value].sort((left, right) => left.localeCompare(right));
}

async function verifyApproval(root) {
  await assertDirectory(root, "approval_evidence_missing");
  const approvalPath = resolve(root, "release-approval.json");
  const checksumPath = resolve(root, "release-approval.sha256");
  await assertRegularNonEmptyFile(approvalPath, "approval_evidence_missing");
  await assertRegularNonEmptyFile(checksumPath, "approval_checksum_missing");

  const checksumRaw = await readFile(checksumPath, "utf8");
  const match = /^([0-9a-f]{64})  release-approval\.json\n$/.exec(checksumRaw);
  if (!match) {
    fail("approval_checksum_invalid", "release-approval.sha256 is malformed");
  }
  const approvalSha256 = await sha256File(approvalPath);
  if (match[1] !== approvalSha256) {
    fail("approval_checksum_mismatch", "release-approval.json checksum does not match");
  }

  const approval = await readJson(approvalPath, "approval_evidence_invalid");
  assertNoForbiddenFields(approval, "approval_sensitive_field_present");
  if (
    !isObject(approval) ||
    approval.schemaVersion !== 1 ||
    approval.kind !== "api-whatsapp-release-approval-evidence" ||
    approval.approved !== true ||
    !isObject(approval.candidate) ||
    !isObject(approval.rollback) ||
    !isObject(approval.certification) ||
    !isObject(approval.provenance)
  ) {
    fail("approval_evidence_invalid", "Approval evidence schema/kind/state is invalid");
  }

  const version = stableVersion(approval.candidate.version, "approval_candidate_invalid", "candidate.version");
  const candidateRevision = revision(
    approval.candidate.revision,
    "approval_candidate_invalid",
    "candidate.revision",
  );
  const candidateImageId = imageId(
    approval.candidate.imageId,
    "approval_candidate_invalid",
    "candidate.imageId",
  );
  const candidateBundleSha = sha256Digest(
    approval.candidate.bundleChecksumsSha256,
    "approval_candidate_invalid",
    "candidate.bundleChecksumsSha256",
  );

  if (approval.certification.passed !== true) {
    fail("approval_certification_invalid", "Final approval must contain a passing certification");
  }
  const certificationCheckedAt = requiredString(
    approval.certification.checkedAt,
    "approval_certification_invalid",
    "certification.checkedAt",
  );
  if (Number.isNaN(Date.parse(certificationCheckedAt))) {
    fail("approval_certification_invalid", "certification.checkedAt must be a valid timestamp");
  }
  const certificationReportSha = sha256Digest(
    approval.certification.reportSha256,
    "approval_certification_invalid",
    "certification.reportSha256",
  );
  const certificationEnvironmentSha = sha256Digest(
    approval.certification.environmentSha256,
    "approval_certification_invalid",
    "certification.environmentSha256",
  );
  const gateNames = validateGateNames(approval.certification.gateNames);

  const rollbackVersion = stableVersion(
    approval.rollback.version,
    "approval_rollback_invalid",
    "rollback.version",
  );
  const rollbackRevision = revision(
    approval.rollback.revision,
    "approval_rollback_invalid",
    "rollback.revision",
  );
  const rollbackImageId = imageId(
    approval.rollback.imageId,
    "approval_rollback_invalid",
    "rollback.imageId",
  );
  const rollbackPolicy = requiredString(
    approval.rollback.rollbackPolicy,
    "approval_rollback_invalid",
    "rollback.rollbackPolicy",
  );
  if (rollbackRevision === candidateRevision) {
    fail("approval_rollback_invalid", "Candidate and rollback revisions must be distinct");
  }

  validateApprovalBoundaries(approval.automationBoundaries);

  const candidateRcRunId = positiveRunId(
    approval.provenance.candidateRcRunId,
    "approval_provenance_invalid",
    "provenance.candidateRcRunId",
  );
  const transitionRunId = positiveRunId(
    approval.provenance.transitionRunId,
    "approval_provenance_invalid",
    "provenance.transitionRunId",
  );
  const certificationRunId = positiveRunId(
    approval.provenance.certificationRunId,
    "approval_provenance_invalid",
    "provenance.certificationRunId",
  );
  sha256Digest(
    approval.provenance.transitionPlanSha256,
    "approval_provenance_invalid",
    "provenance.transitionPlanSha256",
  );

  return {
    version,
    revision: candidateRevision,
    imageId: candidateImageId,
    bundleChecksumsSha256: candidateBundleSha,
    approvalSha256,
    rollback: {
      version: rollbackVersion,
      revision: rollbackRevision,
      imageId: rollbackImageId,
      policy: rollbackPolicy,
    },
    certification: {
      checkedAt: certificationCheckedAt,
      reportSha256: certificationReportSha,
      environmentSha256: certificationEnvironmentSha,
      gateNames,
    },
    sourceRuns: { candidateRcRunId, transitionRunId, certificationRunId },
  };
}

function emit(value) {
  process.stdout.write(`${OUTPUT_MARKER}${JSON.stringify(value)}\n`);
}

async function inspectMode() {
  const approval = await verifyApproval(resolve(envValue("PUBLICATION_APPROVAL_DIR")));
  const approvalRunId = positiveRunId(
    envValue("PUBLICATION_APPROVAL_RUN_ID"),
    "approval_run_id_invalid",
    "PUBLICATION_APPROVAL_RUN_ID",
  );
  emit({
    validated: true,
    version: approval.version,
    revision: approval.revision,
    tag: `v${approval.version}`,
    approvalRunId,
    approvalSha256: approval.approvalSha256,
  });
}

async function readCandidatePackageVersion(path) {
  const packageJson = await readJson(path, "candidate_package_invalid");
  if (!isObject(packageJson)) {
    fail("candidate_package_invalid", "Candidate package.json must be an object");
  }
  return stableVersion(packageJson.version, "candidate_package_invalid", "package.json version");
}

async function writePlan(outputDir, plan, notes) {
  await mkdir(outputDir, { recursive: true });
  const planPath = resolve(outputDir, "release-publication-plan.json");
  await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  const digest = await sha256File(planPath);
  await writeFile(
    resolve(outputDir, "release-publication-plan.sha256"),
    `${digest}  release-publication-plan.json\n`,
    "utf8",
  );
  await writeFile(resolve(outputDir, "release-notes.md"), notes, "utf8");
  return digest;
}

function buildReleaseNotes(repository, approvalRunId, approval) {
  return [
    `# apiWhatsApp v${approval.version}`,
    "",
    `Approved application revision: \`${approval.revision}\``,
    `Approved image ID: \`${approval.imageId}\``,
    `Final approval workflow run: \`${approvalRunId}\``,
    `Repository: \`${repository}\``,
    "",
    "## Rollback reference",
    "",
    `- Version: \`${approval.rollback.version}\``,
    `- Revision: \`${approval.rollback.revision}\``,
    `- Image ID: \`${approval.rollback.imageId}\``,
    `- Policy: \`${approval.rollback.policy}\``,
    "",
    "## Certification evidence",
    "",
    `- Checked at: \`${approval.certification.checkedAt}\``,
    `- Certification report SHA-256: \`${approval.certification.reportSha256}\``,
    `- Approval evidence SHA-256: \`${approval.approvalSha256}\``,
    "",
    "This release publication records the approved source identity only. It does not imply deployment, traffic promotion, registry publication, or database mutation.",
    "",
  ].join("\n");
}

async function planMode() {
  const approval = await verifyApproval(resolve(envValue("PUBLICATION_APPROVAL_DIR")));
  const repository = validateRepository(envValue("PUBLICATION_REPOSITORY"));
  const approvalRunId = positiveRunId(
    envValue("PUBLICATION_APPROVAL_RUN_ID"),
    "approval_run_id_invalid",
    "PUBLICATION_APPROVAL_RUN_ID",
  );
  const ciRunId = positiveRunId(
    envValue("PUBLICATION_CI_RUN_ID"),
    "ci_run_id_invalid",
    "PUBLICATION_CI_RUN_ID",
  );
  if (!booleanEnv("PUBLICATION_REVISION_REACHABLE")) {
    fail("candidate_revision_not_reachable", "Approved revision must be reachable from main");
  }
  if (booleanEnv("PUBLICATION_TAG_EXISTS")) {
    fail("release_tag_exists", "Derived release tag already exists");
  }
  if (booleanEnv("PUBLICATION_RELEASE_EXISTS")) {
    fail("github_release_exists", "GitHub Release already exists for the derived tag");
  }

  const packageVersion = await readCandidatePackageVersion(
    resolve(envValue("PUBLICATION_CANDIDATE_PACKAGE_JSON")),
  );
  if (packageVersion !== approval.version) {
    fail("candidate_version_mismatch", "Candidate package.json version does not match final approval");
  }

  const tag = `v${approval.version}`;
  const plan = {
    schemaVersion: 1,
    kind: "api-whatsapp-release-publication-plan",
    ready: true,
    generatedAt: new Date().toISOString(),
    repository,
    candidate: {
      version: approval.version,
      revision: approval.revision,
      imageId: approval.imageId,
      bundleChecksumsSha256: approval.bundleChecksumsSha256,
    },
    tag: { name: tag, annotated: true, targetRevision: approval.revision },
    approval: { runId: approvalRunId, evidenceSha256: approval.approvalSha256 },
    ci: { runId: ciRunId, revision: approval.revision, conclusion: "success" },
    rollback: approval.rollback,
    certification: {
      checkedAt: approval.certification.checkedAt,
      reportSha256: approval.certification.reportSha256,
      environmentSha256: approval.certification.environmentSha256,
    },
    release: {
      title: `apiWhatsApp ${tag}`,
      draft: false,
      prerelease: false,
      requiredAssets: ["release-approval.json", "release-approval.sha256"],
    },
    automationBoundaries: {
      deploymentPerformed: false,
      trafficPromotionPerformed: false,
      registryPushPerformed: false,
      databaseMutationPerformed: false,
      tagCreationPlanned: true,
      githubReleaseCreationPlanned: true,
    },
  };
  const outputDir = resolve(envValue("PUBLICATION_OUTPUT_DIR"));
  const planSha256 = await writePlan(
    outputDir,
    plan,
    buildReleaseNotes(repository, approvalRunId, approval),
  );
  emit({
    ready: true,
    version: approval.version,
    revision: approval.revision,
    tag,
    approvalRunId,
    ciRunId,
    planSha256,
  });
}

async function verifyPlan(root) {
  await assertDirectory(root, "publication_plan_missing");
  const planPath = resolve(root, "release-publication-plan.json");
  const checksumPath = resolve(root, "release-publication-plan.sha256");
  await assertRegularNonEmptyFile(planPath, "publication_plan_missing");
  await assertRegularNonEmptyFile(checksumPath, "publication_plan_checksum_missing");
  const checksumRaw = await readFile(checksumPath, "utf8");
  const match = /^([0-9a-f]{64})  release-publication-plan\.json\n$/.exec(checksumRaw);
  if (!match || match[1] !== (await sha256File(planPath))) {
    fail("publication_plan_checksum_invalid", "Publication plan checksum is invalid");
  }
  const plan = await readJson(planPath, "publication_plan_invalid");
  if (
    !isObject(plan) ||
    plan.schemaVersion !== 1 ||
    plan.kind !== "api-whatsapp-release-publication-plan" ||
    plan.ready !== true ||
    !isObject(plan.candidate) ||
    !isObject(plan.tag) ||
    !isObject(plan.release) ||
    !isObject(plan.approval) ||
    !isObject(plan.ci)
  ) {
    fail("publication_plan_invalid", "Publication plan schema/kind/state is invalid");
  }
  const repository = validateRepository(plan.repository);
  const version = stableVersion(plan.candidate.version, "publication_plan_invalid", "candidate.version");
  const candidateRevision = revision(plan.candidate.revision, "publication_plan_invalid", "candidate.revision");
  imageId(plan.candidate.imageId, "publication_plan_invalid", "candidate.imageId");
  const tag = requiredString(plan.tag.name, "publication_plan_invalid", "tag.name");
  if (tag !== `v${version}` || plan.tag.annotated !== true || plan.tag.targetRevision !== candidateRevision) {
    fail("publication_plan_invalid", "Publication tag identity is invalid");
  }
  if (
    plan.release.title !== `apiWhatsApp ${tag}` ||
    plan.release.draft !== false ||
    plan.release.prerelease !== false ||
    !Array.isArray(plan.release.requiredAssets) ||
    plan.release.requiredAssets.length !== 2 ||
    !plan.release.requiredAssets.includes("release-approval.json") ||
    !plan.release.requiredAssets.includes("release-approval.sha256")
  ) {
    fail("publication_plan_invalid", "Publication release policy is invalid");
  }
  return {
    plan,
    repository,
    version,
    revision: candidateRevision,
    tag,
    planSha256: match[1],
  };
}

async function recordMode() {
  const verified = await verifyPlan(resolve(envValue("PUBLICATION_PLAN_DIR")));
  const resolvedRevision = revision(
    envValue("PUBLICATION_TAG_RESOLVED_REVISION"),
    "published_tag_invalid",
    "PUBLICATION_TAG_RESOLVED_REVISION",
  );
  if (resolvedRevision !== verified.revision) {
    fail("published_tag_mismatch", "Published tag does not resolve to the approved candidate revision");
  }

  const release = await readJson(
    resolve(envValue("PUBLICATION_RELEASE_JSON")),
    "published_release_invalid",
  );
  if (
    !isObject(release) ||
    !Number.isSafeInteger(release.id) ||
    release.id <= 0 ||
    release.tag_name !== verified.tag ||
    release.name !== `apiWhatsApp ${verified.tag}` ||
    release.draft !== false ||
    release.prerelease !== false ||
    typeof release.html_url !== "string" ||
    release.html_url !== `https://github.com/${verified.repository}/releases/tag/${verified.tag}` ||
    !Array.isArray(release.assets)
  ) {
    fail("published_release_invalid", "Published GitHub Release identity/policy is invalid");
  }
  const assetNames = new Set(
    release.assets
      .filter((asset) => isObject(asset) && typeof asset.name === "string" && asset.size > 0)
      .map((asset) => asset.name),
  );
  for (const requiredAsset of verified.plan.release.requiredAssets) {
    if (!assetNames.has(requiredAsset)) {
      fail("published_release_asset_missing", `Published release is missing ${requiredAsset}`);
    }
  }

  const evidence = {
    schemaVersion: 1,
    kind: "api-whatsapp-release-publication-evidence",
    published: true,
    generatedAt: new Date().toISOString(),
    repository: verified.repository,
    candidate: {
      version: verified.version,
      revision: verified.revision,
      imageId: verified.plan.candidate.imageId,
    },
    tag: {
      name: verified.tag,
      annotated: true,
      resolvedRevision,
    },
    release: {
      id: release.id,
      url: release.html_url,
      title: release.name,
      draft: false,
      prerelease: false,
      assets: [...assetNames].sort((left, right) => left.localeCompare(right)),
    },
    approval: verified.plan.approval,
    ci: verified.plan.ci,
    publicationPlanSha256: verified.planSha256,
    automationBoundaries: {
      deploymentPerformed: false,
      trafficPromotionPerformed: false,
      registryPushPerformed: false,
      databaseMutationPerformed: false,
      gitTagCreated: true,
      githubReleaseCreated: true,
    },
  };
  const outputDir = resolve(envValue("PUBLICATION_OUTPUT_DIR"));
  await mkdir(outputDir, { recursive: true });
  const evidencePath = resolve(outputDir, "release-publication.json");
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  const evidenceSha256 = await sha256File(evidencePath);
  await writeFile(
    resolve(outputDir, "release-publication.sha256"),
    `${evidenceSha256}  release-publication.json\n`,
    "utf8",
  );
  emit({
    published: true,
    version: verified.version,
    revision: verified.revision,
    tag: verified.tag,
    releaseId: release.id,
    releaseUrl: release.html_url,
    evidenceSha256,
  });
}

async function main() {
  const mode = envValue("PUBLICATION_MODE");
  if (mode === "inspect") {
    await inspectMode();
    return;
  }
  if (mode === "plan") {
    await planMode();
    return;
  }
  if (mode === "record") {
    await recordMode();
    return;
  }
  fail("publication_mode_invalid", "PUBLICATION_MODE must be inspect, plan, or record");
}

main().catch((error) => {
  const code = error instanceof PublicationError ? error.code : "release_publication_failed";
  const message =
    error instanceof PublicationError ? error.message : "Release publication evidence processing failed";
  emit({ published: false, error: code, message });
  process.exitCode = 1;
});
