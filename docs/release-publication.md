# Gated GitHub Release Publication

`Release Publication` is the manual publication step after final `Release Approval Evidence`. It converts one exact approved application identity into an immutable annotated Git tag and a non-draft, non-prerelease GitHub Release.

Publication is intentionally separate from deployment and traffic promotion. A published GitHub Release means that a version/revision was approved and recorded; it does **not** mean that customer traffic was switched to that build.

## Prerequisites

Before publication, retain successful evidence for the same candidate through this chain:

```text
successful main CI
  -> Release Candidate Evidence
  -> Release Transition Evidence
  -> controlled production-like deployment
  -> Production Readiness Certification with exact version + full revision
  -> Release Approval Evidence
  -> Release Publication
```

The publication workflow accepts only one input identity source: a successful `Release Approval Evidence` workflow run. Operators do not supply a tag, application version, image ID, or Git revision manually.

## Run the workflow

From the Actions tab, select **Release Publication** on `main` and provide:

- `confirm_publish_release=true`;
- `approval_run_id=<successful Release Approval Evidence run ID>`.

The workflow is serialized through a repository-wide publication concurrency group so two release publications cannot intentionally run in parallel.

The GitHub token is limited to:

- `actions: read` for approval/CI evidence;
- `contents: write` for the annotated tag and GitHub Release.

No production application credential is used.

## Approval provenance gate

The referenced run must:

- belong to this repository;
- use `.github/workflows/release-approval.yml`;
- have workflow name `Release Approval Evidence`;
- have been triggered manually through `workflow_dispatch`;
- have run from `main`;
- be completed successfully;
- expose a full lowercase 40-character workflow head SHA;
- contain exactly one non-expired artifact whose name starts with `api-whatsapp-release-approval-`.

The artifact ZIP is inspected before extraction. Absolute paths, parent-directory traversal, and backslash paths are rejected.

The extracted artifact must contain exactly one `release-approval.json` and one `release-approval.sha256` in the same evidence directory.

## Approval integrity and policy

Before any repository mutation, the publication processor independently verifies:

- the exact checksum syntax and SHA-256 of `release-approval.json`;
- schema version 1 and kind `api-whatsapp-release-approval-evidence`;
- `approved=true`;
- stable `x.y.z` application version;
- full lowercase 40-character candidate revision;
- Docker `sha256:` image ID and candidate bundle digest;
- passing certification metadata and bounded gate names;
- distinct valid rollback version/revision/image identity;
- valid source workflow run IDs and transition-plan digest;
- every pre-publication automation boundary is exactly `false`.

Final release publication intentionally rejects prerelease/build-metadata versions. If prerelease publication is ever required, it must be introduced as a separate explicit policy rather than silently treating it as a stable release.

Evidence is also rejected if it unexpectedly contains fields named like target/base URLs, API keys, authorization headers, message/customer IDs, or payloads.

## Candidate repository and CI gate

The workflow checks the approved revision directly in Git:

1. the approved commit exists;
2. it is reachable from `origin/main`;
3. `package.json` at that exact revision contains the approved version;
4. that exact revision already has at least one successful push-triggered `CI` workflow run on `main`.

The release tag is derived deterministically:

```text
v<approved-version>
```

For example, approval version `0.18.0` can only publish tag `v0.18.0`.

## Existing tag/release preflight

Before generating a ready publication plan, the workflow queries both remote Git tags and GitHub Releases.

Publication fails closed if either of these already exists:

- `refs/tags/v<version>`;
- a GitHub Release for `v<version>`.

The workflow never retargets an existing tag and never silently updates/replaces an existing GitHub Release. This policy treats version publication as immutable.

## Publication plan

A passing preflight generates:

```text
release-publication-plan.json
release-publication-plan.sha256
release-notes.md
```

The plan records only bounded, non-secret evidence:

- repository;
- approved version/revision/image ID and RC bundle digest;
- deterministic tag and exact target revision;
- final approval run ID/evidence digest;
- successful main CI run ID;
- rollback version/revision/image/policy;
- production certification evidence digests;
- non-draft/non-prerelease release policy;
- required approval assets;
- explicit automation boundaries.

The workflow verifies `release-publication-plan.sha256` before mutation.

Release notes are generated from the bounded plan identity. Arbitrary operator notes from upstream artifacts are not copied.

## Repository mutation

Only after every gate above passes does the workflow:

1. create an **annotated** tag targeting the exact approved revision;
2. push only that tag to `origin`;
3. create a GitHub Release using the already-pushed tag with `--verify-tag`;
4. create it as non-draft and non-prerelease;
5. attach the exact `release-approval.json` and `release-approval.sha256` files.

The workflow does not push an application/container image, deploy an environment, modify infrastructure, promote traffic, or mutate a database.

## Post-publication verification

After GitHub Release creation, the workflow re-fetches the tag and release and verifies:

- annotated tag resolves to the approved full revision;
- release tag/name exactly match `v<version>` / `apiWhatsApp v<version>`;
- `draft=false`;
- `prerelease=false`;
- release URL is the expected repository/tag URL;
- both approval assets exist with non-zero size.

It then writes:

```text
release-publication.json
release-publication.sha256
```

The final workflow artifact retains the plan, notes, and publication evidence for 365 days.

Verify publication evidence after extraction with:

```bash
sha256sum -c release-publication.sha256
```

## Partial-failure rule

Tag push and GitHub Release creation cannot be made atomic by GitHub Actions.

If the annotated tag is pushed successfully but GitHub Release creation fails afterward, the workflow **does not delete or move the tag automatically**. A subsequent publication run will detect the existing tag and fail closed.

In that case:

1. inspect the failed workflow and remote tag identity;
2. confirm that the tag still resolves to the exact approved revision;
3. perform an explicit operator remediation according to repository governance;
4. do not force-move the version tag to another revision.

This conservative behavior avoids turning a transient release-creation failure into an automatic destructive mutation.

## Rollback boundary

A GitHub Release is a historical publication record. Application rollback does not delete the release or move its tag.

Runtime rollback should use the rollback image/version/revision and policy captured by `Release Transition Evidence` and carried into final approval. If the database relationship was append-only, backward compatibility must already have been explicitly acknowledged; this publication workflow never performs a schema downgrade.

## Non-goals

Release Publication is not:

- deployment or infrastructure provisioning;
- a production traffic switch;
- a container registry promotion/signing workflow;
- database migration, backup, restore, or downgrade automation;
- production credential verification;
- evidence that optional long-duration external soak testing was performed;
- permission to rewrite an already-published semantic version.

Publication remains an explicit human-triggered action after final technical approval.
