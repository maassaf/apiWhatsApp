# apiWhatsApp Project Status

**Observed:** 2026-12-05 (Asia/Beirut)  
**Canonical source:** https://forgejo.167.86.92.207.nip.io/netctc/apiWhatsApp.git  
**Purpose:** Evidence index for repository and project-chat status; not a release or production certificate.

## Forgejo refs observed

| Ref | Head SHA | Protection |
|---|---|---|
| main (default) | f3b2f264e9fc74ef821ee101bdd000296ee858b9 | Unprotected at observation; write permitted |
| integration/client-webhook-complete | 3feefb4c9e31f4d28a4fcbcc6ccbdab84d0d60e8 | Unprotected |

The project chat reports that PR #156, covering the client-webhook integration, was merged into main. The branch and PR statement is historical chat context; it does not establish current CI, deployment, or production acceptance.

## Repository evidence

The main branch has no root or docs-level AGENTS.md and had no docs/PROJECT_STATUS.md at observation. The repository documents separate test layers in docs/testing.md and non-deploying release evidence gates in docs/production-readiness-certification.md and docs/release-approval.md. Those documents describe procedures and acceptance criteria; they are not evidence that a run passed.

## Current gates and evidence limits

The latest project-chat handoff was titled “CI E2E pendiente.” No fresh exact-SHA CI/E2E result, production-readiness certification, release-approval evidence, or deployment was observed during this status pass. Treat these items as pending verification, not as test failures or passes.

## Provenance

Forgejo branch heads, repository permissions, and documentation inventory were read on 2026-12-05. ChatGPT project apiWhatsApp supplied the PR #156 and pending-CI context. No project tests, live WhatsApp calls, production probes, deployment, or migration were run for this record.