import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

describe("isolated VPS test scaffold", () => {
  const read = (relative: string) =>
    readFileSync(new URL(`../ops/test-vps/${relative}`, import.meta.url), "utf8");

  it("keeps dependency ports private and binds exposed test surfaces to loopback by default", () => {
    const compose = read("compose.yaml");

    expect(compose).not.toContain('"5432:5432"');
    expect(compose).not.toContain('"6379:6379"');
    expect(compose).not.toContain('"5672:5672"');
    expect(compose).toContain(
      '"${RABBITMQ_MANAGEMENT_BIND_ADDRESS:-127.0.0.1}:${RABBITMQ_MANAGEMENT_PORT:-15682}:15672"',
    );
    expect(compose).toContain(
      '"${API_BIND_ADDRESS:-127.0.0.1}:${API_PORT:-4310}:3000"',
    );
  });

  it("uses a dedicated migration image and explicitly runs it before API/worker startup", () => {
    const compose = read("compose.yaml");
    const deploy = read("deploy.sh");

    expect(compose).toContain("target: build");
    expect(compose).toContain('command: ["npm", "run", "prisma:deploy"]');
    expect(compose).toContain("target: runtime");

    const migratePosition = deploy.indexOf('"${compose[@]}" run --rm migrate');
    const runtimePosition = deploy.indexOf('"${compose[@]}" up -d api worker');
    expect(migratePosition).toBeGreaterThan(0);
    expect(runtimePosition).toBeGreaterThan(migratePosition);
  });

  it("never commits runtime secret values in the template", () => {
    const env = read("runtime.env.example");
    for (const key of [
      "POSTGRES_PASSWORD",
      "RABBITMQ_DEFAULT_PASS",
      "API_KEY_HASH_SECRET",
      "META_APP_SECRET",
      "META_WEBHOOK_VERIFY_TOKEN",
      "METRICS_BEARER_TOKEN",
      "CLIENT_WEBHOOK_SECRET_ENCRYPTION_KEY",
    ]) {
      expect(env).toContain(`${key}=\n`);
    }

    const ignore = read(".gitignore");
    expect(ignore).toContain("runtime.env");
    expect(ignore).toContain("state/");
  });

  it("excludes runtime secrets and state from the Docker build context", () => {
    const dockerignore = readFileSync(
      new URL("../.dockerignore", import.meta.url),
      "utf8",
    );
    expect(dockerignore).toContain("ops/test-vps/runtime.env");
    expect(dockerignore).toContain("ops/test-vps/state");
  });

  it.each([
    "deploy.sh",
    "bootstrap-test-tenant.sh",
    "down.sh",
    "init-runtime-env.sh",
    "certify.sh",
    "preflight.sh",
    "verify-candidate.sh",
  ])("keeps %s executable in git", (script) => {
    const path = fileURLToPath(
      new URL(`../ops/test-vps/${script}`, import.meta.url),
    );
    expect(statSync(path).mode & 0o111).not.toBe(0);
  });

  it("runs host preflight before image build and applies container resource ceilings", () => {
    const deploy = read("deploy.sh");
    const compose = read("compose.yaml");
    const env = read("runtime.env.example");
    const preflight = read("preflight.sh");

    const preflightPosition = deploy.indexOf('"$SCRIPT_DIR/preflight.sh"');
    const verifyPosition = deploy.indexOf('"$SCRIPT_DIR/verify-candidate.sh"');
    const buildPosition = deploy.indexOf('"${compose[@]}" build --pull migrate');
    expect(preflightPosition).toBeGreaterThan(0);
    expect(verifyPosition).toBeGreaterThan(preflightPosition);
    expect(buildPosition).toBeGreaterThan(verifyPosition);

    expect(preflight).toContain("TEST_VPS_MIN_FREE_DISK_MB");
    expect(preflight).toContain("TEST_VPS_MIN_AVAILABLE_MEMORY_MB");
    expect(preflight).toContain("Host TCP port $port is already in use");
    expect(compose).toContain("mem_limit:");
    expect(compose).toContain('cpus: "');
    expect(env).toContain("API_MEMORY_LIMIT=1g");
    expect(env).toContain("WORKER_MEMORY_LIMIT=1g");
    expect(env).toContain("CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT=25");
    expect(env).toContain("CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT=100");
  });

  it("rechecks exact HEAD and a clean source tree after candidate verification", () => {
    const deploy = read("deploy.sh");
    const verify = read("verify-candidate.sh");

    expect(verify).toContain('final_revision="$(git rev-parse HEAD)"');
    expect(verify).toContain(
      '[[ "$final_revision" == "$APP_REVISION" ]] || fail "Repository HEAD changed during candidate verification"',
    );
    expect(verify).toContain(
      '[[ -z "$(git status --porcelain)" ]] || fail "Repository became dirty during candidate verification"',
    );

    expect(deploy).toContain(
      'post_verify_revision="$(git rev-parse HEAD)"',
    );
    expect(deploy).toContain(
      '[[ "$post_verify_revision" == "$APP_REVISION" ]] || fail "Repository HEAD changed after candidate verification"',
    );
    expect(deploy).toContain(
      '[[ -z "$(git status --porcelain)" ]] || fail "Repository became dirty after candidate verification"',
    );

    const verifyRun = deploy.indexOf('"$SCRIPT_DIR/verify-candidate.sh"');
    const finalCleanCheck = deploy.indexOf(
      'Repository became dirty after candidate verification',
    );
    const persistentBuild = deploy.indexOf(
      '"${compose[@]}" build --pull migrate',
    );
    expect(verifyRun).toBeGreaterThan(0);
    expect(finalCleanCheck).toBeGreaterThan(verifyRun);
    expect(persistentBuild).toBeGreaterThan(finalCleanCheck);
  });

  it("protects persistent Compose ownership and isolates verifier projects by SHA", () => {
    const preflight = read("preflight.sh");
    const deploy = read("deploy.sh");
    const down = read("down.sh");
    const verify = read("verify-candidate.sh");

    expect(preflight).toContain("PROJECT_MARKER");
    expect(preflight).toContain("already has containers/volumes/network without an apiWhatsApp test ownership marker");
    expect(preflight).toContain("${project_name}_postgres_data");
    expect(preflight).toContain("${project_name}_redis_data");
    expect(preflight).toContain("${project_name}_rabbitmq_data");
    expect(preflight).toContain("${project_name}_default");
    expect(preflight).toContain("--project-name");
    expect(deploy).toContain('PROJECT_MARKER="$STATE_DIR/project-name"');
    expect(deploy).toContain('printf \'%s\\n\' "$project_name" > "$PROJECT_MARKER"');
    expect(down).toContain("Missing project ownership marker; refusing to operate");
    expect(down).toContain("Configured Compose project does not match");
    expect(verify).toContain("apiwhatsapp-test-verify-${APP_REVISION:0:12}");
  });
  it("runs candidate gates in an ephemeral no-host-port verifier before deployment", () => {
    const verify = read("verify-candidate.sh");
    const compose = read("compose.verify.yaml");
    const deploy = read("deploy.sh");

    expect(compose).not.toContain("ports:");
    expect(compose).not.toContain("volumes:");
    expect(compose).toContain("tmpfs:");
    expect(compose).toContain(
      'image: ${VERIFY_BUILD_IMAGE:?VERIFY_BUILD_IMAGE is required}',
    );

    for (const gate of [
      "gate=build",
      "gate=lint-unit",
      "gate=runtime-security",
      "gate=dependency-security",
      "gate=integration",
      "gate=production-image",
    ]) {
      expect(verify).toContain(gate);
    }

    expect(verify).toContain("npm run lint && npm test");
    expect(verify).toContain(
      "npm ci --omit=dev --omit=peer --omit=optional --ignore-scripts",
    );
    expect(verify).toContain(
      "npm ci --include=dev --include=peer --include=optional --ignore-scripts",
    );
    expect(compose).toContain("npm run prisma:deploy && npm run test:integration:ci");
    expect(verify).toContain("docker-production-config-smoke.sh");
    expect(verify).toContain("down --volumes --remove-orphans");

    const verifyPosition = deploy.indexOf('"$SCRIPT_DIR/verify-candidate.sh"');
    const dependencyStartPosition = deploy.indexOf(
      '"${compose[@]}" up -d postgres redis rabbitmq',
    );
    expect(verifyPosition).toBeGreaterThan(0);
    expect(dependencyStartPosition).toBeGreaterThan(verifyPosition);
  });

  it("binds tenant bootstrap tooling to the exact deployed revision and owned project", () => {
    const bootstrap = read("bootstrap-test-tenant.sh");

    expect(bootstrap).toContain(
      'DEPLOYED_REVISION_FILE="$STATE_DIR/deployed-revision"',
    );
    expect(bootstrap).toContain(
      '[[ "$APP_REVISION" == "$deployed_revision" ]]',
    );
    expect(bootstrap).toContain(
      'container_revision="$("${compose[@]}" exec -T api printenv APP_REVISION',
    );
    expect(bootstrap).toContain(
      '[[ "$container_revision" == "$deployed_revision" ]]',
    );
    expect(bootstrap).toContain("PROJECT_MARKER");
    expect(bootstrap).toContain("--project-name");
  });

  it("keeps certification API keys ephemeral and out of repository state", () => {
    const certify = read("certify.sh");
    expect(certify).toContain(
      ': "${CERTIFICATION_API_KEY:?Export CERTIFICATION_API_KEY',
    );
    expect(certify).toContain("-e CERTIFICATION_API_KEY");
    expect(certify).not.toContain("runtime.env=");
    expect(certify).not.toContain("CERTIFICATION_API_KEY >>");
    expect(certify).not.toContain("CERTIFICATION_API_KEY=");
    expect(certify).toContain(
      "CERTIFICATION_EXPECTED_REVISION=$APP_REVISION",
    );
  });

  it("uses a credential-free source label rather than the raw git remote", () => {
    const deploy = read("deploy.sh");
    expect(deploy).toContain(
      'APP_SOURCE_URL="https://github.com/netctc/apiWhatsApp"',
    );
    expect(deploy).not.toContain("git remote get-url origin");
  });
});
