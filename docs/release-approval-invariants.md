# Release Approval Source Invariants

The final `Release Approval Evidence` workflow runs two fail-closed validation layers through `npm run approve:release`:

1. `release-approval-invariants.mjs` independently checks internal consistency of the transition and production-certification source fields.
2. `release-approval-evidence.mjs` verifies bundle/checksum identity across the candidate RC, transition plan, and certification artifacts and writes the final checksum-protected approval record.

Both layers must pass. The prevalidation layer does not write release evidence and does not perform any deployment or infrastructure action.

## Why source invariants are checked separately

A derived boolean such as `ready=true`, `passed=true`, or a gate value of `true` is useful evidence only when the source values behind that decision agree with it. The final approval path therefore rejects internally contradictory artifacts even when their top-level booleans look green.

This defense is intentionally redundant with the upstream evidence generators. It keeps the final approval boundary fail closed if an upstream generator regresses or a future schema change accidentally produces inconsistent fields.

## Certification invariants

A certification presented for final approval must not contain an `error` field at all when `passed=true`.

The following core gates must be present and exactly `true`:

- `liveHttp`
- `liveStatus`
- `version`
- `revision`
- `readyHttp`
- `readyStatus`
- `readyDependencies`
- `readyLatency`
- `operationsHttp`
- `outboxPending`
- `outboxDue`
- `outboxWithErrors`
- `outboxOldestAge`

Any additional gate recorded in the report must also be exactly `true`.

The gate booleans are then checked against their source data:

- readiness must report HTTP `200` and status `ready`;
- PostgreSQL, Redis, RabbitMQ, and configured media storage must each report `status=up`;
- readiness latency and maximum latency must be finite/bounded and the measured latency must not exceed the recorded maximum;
- operations must report HTTP `200`;
- outbox pending, due, error, and oldest-age values must be non-negative and bounded;
- recorded outbox thresholds must be valid bounded integers;
- each outbox source value must satisfy its recorded threshold.

Optional inbox SLA gates are correlated in the same way. When an inbox SLA threshold is disabled (`null`), its gate must be absent. When enabled, the corresponding gate must be `true`, the source counter must be present and non-negative, and the counter must not exceed the threshold.

## Transition invariants

The transition plan is additionally checked against the supplied candidate RC manifest:

- `candidate.imageArchive` must exactly match the candidate manifest image archive;
- rollback image archive must be a safe evidence basename;
- rollback bundle checksum identity must be a lowercase SHA-256 digest;
- candidate and rollback migration counts must be non-negative safe integers within the bounded evidence limit;
- each added migration entry must use the expected `prisma/migrations/<migration>/migration.sql` path form and a lowercase SHA-256 digest;
- added migrations must be unique and sorted by path.

Migration relationship consistency is checked independently:

### `same_schema`

- candidate count equals rollback count;
- `added` is empty.

### `append_only`

- candidate count is greater than rollback count;
- the number of `added` entries equals the count delta;
- database backward-compatibility acknowledgement is `true`.

The existing release-approval correlator still verifies the stronger cross-artifact identity rules, transition-plan checksum, rollback policy, exact version/revision, certification identity, and final output checksum.

## Failure handling

An invariant failure emits one bounded diagnostic line prefixed with:

```text
[release-approval-invariants]
```

and exits non-zero before final approval evidence is generated.

Do not edit an upstream artifact to make this gate pass. Re-run the upstream RC, transition, or production certification workflow so that a new immutable artifact correctly represents the intended candidate.

## Security and automation boundary

This validation reads already-downloaded evidence directories only. It does not use target URLs, API keys, Meta credentials, customer identifiers, message payloads, deployment credentials, or registry credentials. It does not deploy, promote traffic, push an image, create tags/releases, or mutate/downgrade a database.
