# Isolated VPS test environment

This directory prepares a production-like **test copy** of apiWhatsApp without embedding VPS credentials, customer data, Meta tokens, domains, or TLS material in the repository.

## Isolation defaults

- Compose project: `apiwhatsapp-test`.
- API host bind: `127.0.0.1:4310`.
- RabbitMQ management host bind: `127.0.0.1:15682`.
- PostgreSQL, Redis and RabbitMQ AMQP have **no host port exposure**.
- PostgreSQL, Redis and RabbitMQ use dedicated named volumes under the Compose project.
- API and worker use the normal slim production runtime image.
- Each service has configurable CPU/RAM ceilings; defaults are limits, not reservations.
- A read-only preflight requires sufficient free disk/memory and rejects initial host-port collisions before any image build.
- Prisma migrations run separately from the Dockerfile `build` target, which contains the Prisma CLI and migration files.
- `down.sh` preserves persistent data unless `--destroy-data` is explicitly supplied.

These defaults are intended to avoid collisions with unrelated VPS stacks. Host-specific ports can be changed in `runtime.env`.

## Prepare configuration

```bash
cd ops/test-vps
cp runtime.env.example runtime.env
chmod 600 runtime.env
```

For the default isolated smoke-test configuration, generate fresh internal secrets automatically:

```bash
./ops/test-vps/init-runtime-env.sh
```

Use `--force` only when you intentionally want to replace an existing test secret file. PostgreSQL/RabbitMQ passwords are generated URL-safe because they are interpolated into internal connection URLs.

The generated Meta app secret and verify token are synthetic bootstrap values. They make production configuration fail-closed checks meaningful, but **do not certify real Meta/WhatsApp traffic**. Replace provider credentials later when a real provider integration test is explicitly required.

## Verify, then deploy the exact checked-out revision

The repository must be clean. The deployment path records and verifies the exact 40-character Git revision.

Before any persistent test dependency/API/worker startup, `deploy.sh` runs `verify-candidate.sh`. The verifier uses a separate ephemeral Compose project with no host ports and no persistent volumes. It reproduces the CI build/lint/unit gates, runtime and full dependency-security policies, fresh-database migrations, real integration/load smoke tests, and production-image identity/fail-closed bootstrap checks. The ephemeral verification project is removed on success or failure.

```bash
./ops/test-vps/deploy.sh
```

Sequence:

1. validate local prerequisites and secret file;
2. run the host preflight (disk, available memory, Docker status and initial port collisions);
3. derive immutable source revision and package version;
4. run the ephemeral exact-SHA candidate verifier;
5. require build, lint, unit, runtime-security, dependency-security, integration and production-image smoke gates to pass;
6. validate persistent-test Compose rendering;
7. build the migration image (the runtime image is reused from the successful verifier);
8. start isolated PostgreSQL, Redis and RabbitMQ;
9. apply `prisma migrate deploy`;
10. start API and worker;
11. require liveness with the exact revision;
12. require dependency readiness;
13. record deployed revision/version under ignored `ops/test-vps/state/`.

The API remains loopback-only by default. Put TLS/reverse proxy in front of it later rather than exposing port 3000 or the database directly.

## Bootstrap a test tenant

After the bootstrap-scope alignment change is integrated:

```bash
./ops/test-vps/bootstrap-test-tenant.sh "apiWhatsApp Test" apiwhatsapp-test vps-test-bootstrap
```

The command prints the raw API key **once**. Store it securely; it is not written to `runtime.env` or repository state.

## Run production-readiness certification

After bootstrapping the test tenant, keep the one-time API key only in the shell environment:

```bash
export CERTIFICATION_API_KEY='wapi_...'
./ops/test-vps/certify.sh
unset CERTIFICATION_API_KEY
```

The helper runs the repository's read-only certification runner from the migration/build image against `http://api:3000` on the internal Compose network. It verifies the exact package version and 40-character deployed Git revision, dependency readiness, outbox gates, and—once #178 is integrated—strict client-webhook backlog/failure gates.

The API key is passed as an environment variable to the one-shot container and is not written to `runtime.env`, state files, image labels, or certification output.

## Stop or destroy

Preserve data:

```bash
./ops/test-vps/down.sh
```

Explicitly destroy the isolated test volumes:

```bash
./ops/test-vps/down.sh --destroy-data
```

Never use `--destroy-data` during a normal update.

## Promotion boundary

This scaffold is not permission to deploy an arbitrary red commit. Use it only after the selected candidate has:

- consistent ordered migrations;
- production bootstrap validation passing;
- transport hardenings integrated;
- normally, real GitHub CI build/unit/security/integration steps executing and sufficiently green for test deployment;
- if GitHub Hosted Actions is demonstrably failing before runner assignment (zero executed steps and no job logs), the exact-SHA VPS verifier must pass every replicated gate before a **test-only** deployment. This exception never authorizes merge, release or production promotion; GitHub CI must still become genuinely green for those transitions;
- an exact candidate SHA selected.

After deployment, use `/api/health/live`, `/api/health/ready`, tenant operations, and the production-readiness certification workflow before treating the environment as validated.
