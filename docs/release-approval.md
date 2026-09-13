# Final Release Approval Evidence

`Release Approval Evidence` is the final non-deploying correlation gate in the apiWhatsApp release evidence chain. It proves that the exact Release Candidate bundle, the accepted rollback/transition plan, and a successful Production Readiness Certification all refer to the same candidate version and full Git revision.

The gate does **not** deploy, promote traffic, push an image, create a Git tag or GitHub Release, mutate a database, or use production application credentials.

## Why this gate exists

The release process intentionally produces separate evidence artifacts:

1. Release Candidate Evidence proves the identity and integrity of an exact build.
2. Release Transition Evidence proves that a known-good rollback image exists and classifies database-history compatibility.
3. Production Readiness Certification proves that a deployed production-like API reports the expected build identity and passes readiness/backlog gates.

A green result from each workflow is not sufficient if the workflows refer to different revisions. Final approval therefore correlates the artifacts themselves and fails closed on any identity mismatch.

## Required source runs

Run **Release Approval Evidence** from the Actions tab on `main` with:

- `confirm_release_approval=true`;
- `candidate_rc_run_id`: successful `Release Candidate Evidence` run for the candidate;
- `transition_run_id`: successful `Release Transition Evidence` run for that candidate;
- `certification_run_id`: successful `Production Readiness Certification` run for the deployed candidate.

The three run IDs must be positive and distinct.

Each referenced run must:

- belong to this repository;
- use the expected workflow file and workflow name;
- have been triggered by `workflow_dispatch`;
- have run on `main`;
- be `completed` with conclusion `success`;
- expose a full lowercase 40-character head SHA;
- contain exactly one expected, non-expired evidence artifact.

Archive entries are inspected before extraction. Absolute paths, parent traversal, and backslash paths are rejected.

## Candidate RC verification

The gate independently verifies the candidate `checksums.sha256` document:

- safe, unique and sorted bundle basenames;
- every listed file exists, is non-empty and matches its SHA-256 digest;
- `release-manifest.json` is checksum-covered and uses the supported release-candidate schema/kind;
- application name/version and exact full source revision are valid;
- promotion version/revision exactly match application/source identity;
- Docker image ID is a `sha256:` identity;
- the image archive is checksum-covered and its digest matches the manifest.

The SHA-256 of the complete candidate checksum document becomes the candidate bundle identity used to correlate the transition plan.

## Transition verification

The gate verifies `release-transition-plan.sha256` before reading the plan. The plan must:

- use schema version 1 and kind `api-whatsapp-release-transition-evidence`;
- have `ready=true`;
- carry candidate version, revision, image ID, and candidate bundle-checksum digest exactly matching the supplied RC bundle;
- carry certification expected version/revision exactly matching the candidate;
- contain a distinct, valid rollback version/revision/image identity;
- classify migrations as `same_schema` or `append_only`;
- use the corresponding rollback policy;
- for `append_only`, record `databaseCompatibilityAcknowledged=true`;
- never claim that automatic database downgrade was performed or proven safe.

This gate does not reinterpret database compatibility. It verifies the decision and evidence produced by Release Transition Evidence.

## Certification verification

The referenced certification workflow must have succeeded, and both `certification.json` and `environment.json` are validated.

Final approval requires stricter identity rules than the standalone certification runner:

- `certification.json.passed=true`;
- every recorded certification gate is exactly `true`;
- expected version equals the candidate version;
- expected revision is present and equals the candidate **full 40-character Git SHA**;
- observed `/api/health/live` version and revision exactly equal the candidate;
- liveness HTTP status is 200 and status is `ok`;
- `environment.json.runId` equals the referenced certification run;
- `environment.json.expected.version` and `.revision` are explicit exact values, not the `package.json` fallback and not a blank revision;
- the certification was run with HTTPS required.

A certification that omitted `expected_revision`, or that left `expected_version` implicit, can still be useful operationally but cannot be promoted to final release approval evidence.

The approval runner also rejects certification documents that unexpectedly contain fields named like target/base URLs, API keys, authorization data, message/customer IDs, or payloads. Unknown operational notes are never copied into final evidence.

## Output artifact

A passing run writes:

```text
release-approval.json
release-approval.sha256
```

Verify it after extraction with:

```bash
sha256sum -c release-approval.sha256
```

`release-approval.json` contains only bounded, non-secret evidence:

- exact candidate version, revision, image ID, and RC bundle checksum-document digest;
- rollback version/revision/image ID, migration relationship, rollback policy, and compatibility acknowledgement state;
- certification pass state, timestamp, evidence-file digests, and gate names;
- source workflow run IDs and transition-plan digest;
- explicit automation boundaries stating that deployment, traffic promotion, registry push, tag/release creation, and database mutation were not performed.

It intentionally excludes target URLs, API keys, environment labels, raw responses, message/customer identifiers, and arbitrary operator notes.

## Controlled release sequence

The complete evidence chain is:

```text
successful main CI
  -> candidate Release Candidate Evidence
  -> known-good rollback Release Candidate Evidence
  -> Release Transition Evidence
  -> controlled deployment of the exact candidate image
  -> Production Readiness Certification with explicit exact version + full revision
  -> optional isolated external capacity/soak evidence when required by the release plan
  -> Release Approval Evidence
  -> human release-owner decision
  -> traffic promotion and/or publication through the separately controlled deployment process
```

If the final approval gate fails, do not compensate by editing an artifact or weakening an identity gate. Re-run the incorrect upstream workflow against the exact intended candidate and then generate a new approval artifact.

## Non-goals

Final Release Approval Evidence is not:

- deployment automation;
- a traffic switch;
- a registry promotion or image-signing system;
- a Git tag/GitHub Release publisher;
- a database backup/restore or downgrade test;
- a replacement for infrastructure sizing, cost review, Meta throughput/account verification, alert routing, or rollback drills;
- evidence that optional external soak testing was performed unless that evidence is separately retained by the release owner.

The gate closes cross-artifact identity drift. Operational authorization to release remains a human/process decision outside this workflow.
