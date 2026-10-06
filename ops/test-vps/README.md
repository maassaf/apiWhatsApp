# Isolated VPS test environment

This directory prepares a production-like **test copy** of apiWhatsApp without embedding VPS credentials, customer data, Meta tokens, domains, or TLS material in the repository.

## Isolation defaults

- Compose project: `apiwhatsapp-test`.
- API host bind: `127.0.0.1:4310`.
- RabbitMQ management host bind: `127.0.0.1:15682`.
- PostgreSQL, Redis and RabbitMQ AMQP have **no host port exposure**.
- PostgreSQL, Redis and RabbitMQ use dedicated named volumes under the Compose project.
- API and worker use the normal slim production runtime image.
- Prisma migrations run separately from the Dockerfile `build` target, which contains the Prisma CLI and migration files.
- `down.sh` preserves persistent data unless `--destroy-data` is explicitly supplied.

These defaults are intended to avoid collisions with unrelated VPS stacks. Host-specific ports can be changed in `runtime.env`.

## Prepare configuration

```bash
cd ops/test-vps
cp runtime.env.example runtime.env
chmod 600 runtime.env
```

Fill every blank secret. Use URL-safe random values for PostgreSQL/RabbitMQ passwords because they are interpolated into internal connection URLs.

For an isolated first test, the Meta credentials only need to satisfy production bootstrap validation if no real Meta traffic will be sent. Do not mistake placeholder credentials for a provider-integration certification.

## Deploy or update the exact checked-out revision

The repository must be clean. The script records and verifies the exact 40-character Git revision.

```bash
./ops/test-vps/deploy.sh
```

Sequence:

1. validate local prerequisites and secret file;
2. derive immutable source revision and package version;
3. validate Compose rendering;
4. build the migration image and production runtime image;
5. start PostgreSQL, Redis and RabbitMQ;
6. apply `prisma migrate deploy`;
7. start API and worker;
8. require liveness with the exact revision;
9. require dependency readiness;
10. record deployed revision/version under ignored `ops/test-vps/state/`.

The API remains loopback-only by default. Put TLS/reverse proxy in front of it later rather than exposing port 3000 or the database directly.

## Bootstrap a test tenant

After the bootstrap-scope alignment change is integrated:

```bash
./ops/test-vps/bootstrap-test-tenant.sh "apiWhatsApp Test" apiwhatsapp-test vps-test-bootstrap
```

The command prints the raw API key **once**. Store it securely; it is not written to `runtime.env` or repository state.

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
- real CI build/unit/security/integration steps executing and sufficiently green for test deployment;
- transport hardenings integrated;
- an exact candidate SHA selected.

After deployment, use `/api/health/live`, `/api/health/ready`, tenant operations, and the production-readiness certification workflow before treating the environment as validated.
