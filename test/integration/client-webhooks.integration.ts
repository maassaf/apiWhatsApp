import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server } from "node:http";
import { ValidationPipe, type INestApplication, type INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import request from "supertest";
import { ApiScope } from "../../src/auth/auth.constants.js";
import { generateApiKey, hashApiKey } from "../../src/auth/api-key.util.js";
import { ClientWebhookEventType } from "../../src/client-webhooks/client-webhook.types.js";
import {
  ConsentStatus,
  MessageStatus,
} from "../../src/generated/prisma/client.js";
import { PrismaService } from "../../src/prisma/prisma.service.js";

interface WebhookCall {
  rawBody: string;
  headers: IncomingHttpHeaders;
  responseStatus: number;
}

const PHONE = "96170123456";
const API_KEY_HASH_SECRET =
  "integration-api-key-hash-secret-0123456789abcdef";
const CLIENT_WEBHOOK_KEY = Buffer.alloc(32, 7).toString("base64");

function requireInfrastructure(): void {
  for (const name of ["DATABASE_URL", "REDIS_URL", "RABBITMQ_URL"] as const) {
    if (!process.env[name]) {
      throw new Error(`${name} is required for integration tests`);
    }
  }
}

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Unable to determine integration server port"));
        return;
      }
      resolve(address.port);
    });
  });
}

async function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function waitUntil<T>(
  operation: () => Promise<T | undefined>,
  description: string,
  timeoutMs = 30000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await operation();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("client webhook end-to-end certification", () => {
  let app: INestApplication;
  let worker: INestApplicationContext;
  let prisma: PrismaService;
  let metaServer: Server;
  let receiverServer: Server;
  let tenantId: string;
  let apiKey: string;
  let endpointId: string;
  let signingSecret: string;
  let senderProviderId: string;
  let receiverStatus = 204;
  const webhookCalls: WebhookCall[] = [];

  beforeAll(async () => {
    requireInfrastructure();

    let metaSequence = 0;
    metaServer = createServer(async (req, res) => {
      if (req.method !== "POST" || !req.url?.endsWith("/messages")) {
        res.statusCode = 404;
        res.end();
        return;
      }
      await readRawBody(req);
      metaSequence += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          messages: [{ id: `wamid.webhook.integration.${metaSequence}` }],
        }),
      );
    });
    const metaPort = await listen(metaServer);

    receiverServer = createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/webhook") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const rawBody = (await readRawBody(req)).toString("utf8");
      const status = receiverStatus;
      webhookCalls.push({
        rawBody,
        headers: req.headers,
        responseStatus: status,
      });
      res.statusCode = status;
      res.end();
    });
    const receiverPort = await listen(receiverServer);

    process.env.NODE_ENV = "test";
    process.env.API_KEY_HASH_SECRET = API_KEY_HASH_SECRET;
    process.env.CLIENT_WEBHOOK_SECRET_ENCRYPTION_KEY = CLIENT_WEBHOOK_KEY;
    process.env.CLIENT_WEBHOOK_HTTP_TIMEOUT_MS = "3000";
    process.env.CLIENT_WEBHOOK_PROCESSOR_INTERVAL_MS = "100";
    process.env.CLIENT_WEBHOOK_PROCESSOR_BATCH_SIZE = "20";
    process.env.CLIENT_WEBHOOK_PROCESSOR_LEASE_MS = "5000";
    process.env.CLIENT_WEBHOOK_MAX_ATTEMPTS = "3";
    process.env.META_GRAPH_API_VERSION = "v99.0";
    process.env.META_GRAPH_API_BASE_URL = `http://127.0.0.1:${metaPort}`;
    process.env.META_HTTP_TIMEOUT_MS = "3000";
    process.env.META_APP_SECRET = "integration-meta-app-secret";
    process.env.META_WEBHOOK_VERIFY_TOKEN = "integration-verify-token";
    process.env.TEST_META_ACCESS_TOKEN = "integration-meta-access-token";
    process.env.OUTBOUND_QUEUE_NAME =
      `whatsapp.client-webhook.integration.${process.pid}.${Date.now()}`;
    process.env.OUTBOX_POLL_INTERVAL_MS = "50";
    process.env.OUTBOX_BATCH_SIZE = "50";
    process.env.OUTBOUND_WORKER_PREFETCH = "20";
    process.env.OUTBOUND_WORKER_PREFETCH_TRANSACTIONAL = "20";
    process.env.OUTBOUND_MESSAGE_LEASE_MS = "5000";
    process.env.DEFAULT_OUTBOUND_RATE_LIMIT_PER_SECOND = "500";

    const [{ AppModule }, { WorkerModule }] = await Promise.all([
      import("../../src/app.module.js"),
      import("../../src/worker/worker.module.js"),
    ]);

    app = await NestFactory.create(AppModule, {
      logger: false,
      rawBody: true,
    });
    app.setGlobalPrefix("api");
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.listen(0, "127.0.0.1");
    worker = await NestFactory.createApplicationContext(WorkerModule, {
      logger: false,
    });
    prisma = app.get(PrismaService);

    const suffix = `${process.pid}-${Date.now()}`;
    const tenant = await prisma.tenant.create({
      data: {
        name: `Client Webhook Integration ${suffix}`,
        slug: `client-webhook-integration-${suffix}`,
      },
    });
    tenantId = tenant.id;

    const generated = generateApiKey();
    apiKey = generated.rawKey;
    await prisma.apiKey.create({
      data: {
        tenantId,
        name: "client-webhook-integration",
        prefix: generated.prefix,
        keyHash: hashApiKey(apiKey, API_KEY_HASH_SECRET),
        scopes: [
          ApiScope.MESSAGES_READ,
          ApiScope.MESSAGES_WRITE,
          ApiScope.CLIENT_WEBHOOKS_READ,
          ApiScope.CLIENT_WEBHOOKS_WRITE,
          ApiScope.OPERATIONS_READ,
        ],
      },
    });

    await prisma.contact.create({
      data: {
        tenantId,
        phone: PHONE,
        name: "Webhook Integration Contact",
        consentStatus: ConsentStatus.OPTED_IN,
        consentSource: "integration-test",
        consentAt: new Date(),
        lastInboundAt: new Date(),
        serviceWindowExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    senderProviderId = String(Date.now());
    await prisma.whatsAppPhoneNumber.create({
      data: {
        tenantId,
        providerPhoneNumberId: senderProviderId,
        wabaId: `${senderProviderId}1`,
        displayPhoneNumber: "+961 70 123 456",
        credentialRef: "env:TEST_META_ACCESS_TOKEN",
        rateLimitPerSecond: 500,
        active: true,
        isDefault: true,
      },
    });

    const created = await request(app.getHttpServer())
      .post("/api/v1/client-webhooks")
      .set("X-API-Key", apiKey)
      .send({
        name: "integration receiver",
        url: `http://127.0.0.1:${receiverPort}/webhook`,
        events: [ClientWebhookEventType.MESSAGE_SUBMITTED],
      })
      .expect(201);

    endpointId = created.body.id as string;
    signingSecret = created.body.signingSecret as string;
    expect(signingSecret).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  afterAll(async () => {
    if (prisma && tenantId) {
      await prisma.clientWebhookDelivery.deleteMany({ where: { tenantId } });
      await prisma.clientWebhookEndpoint.deleteMany({ where: { tenantId } });
      await prisma.auditLog.deleteMany({ where: { tenantId } });

      const messages = await prisma.message.findMany({
        where: { tenantId },
        select: { id: true },
      });
      const messageIds = messages.map((message) => message.id);
      if (messageIds.length > 0) {
        await prisma.outboxEvent.deleteMany({
          where: { aggregateId: { in: messageIds } },
        });
        await prisma.message.deleteMany({
          where: { id: { in: messageIds } },
        });
      }

      await prisma.conversationNote.deleteMany({ where: { tenantId } });
      await prisma.conversation.deleteMany({ where: { tenantId } });
      await prisma.contact.deleteMany({ where: { tenantId } });
      await prisma.whatsAppPhoneNumber.deleteMany({ where: { tenantId } });
      await prisma.apiKey.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }

    await worker?.close();
    await app?.close();
    await closeServer(receiverServer);
    await closeServer(metaServer);
  });

  it("serializes concurrent endpoint creation at the active tenant cap", async () => {
    const previousActiveCap =
      process.env.CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT;
    const previousTotalCap =
      process.env.CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT;
    process.env.CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT = "2";
    process.env.CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT = "10";

    let createdEndpointId: string | undefined;
    try {
      const requests = ["a", "b"].map((suffix) =>
        request(app.getHttpServer())
          .post("/api/v1/client-webhooks")
          .set("X-API-Key", apiKey)
          .send({
            name: `cap-race-${suffix}-${Date.now()}`,
            url: `http://127.0.0.1:65532/cap-race-${suffix}`,
            events: [ClientWebhookEventType.MESSAGE_SUBMITTED],
          }),
      );

      const responses = await Promise.all(requests);
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([201, 409]);

      const created = responses.find((response) => response.status === 201);
      const rejected = responses.find((response) => response.status === 409);
      expect(created?.body).toEqual(
        expect.objectContaining({
          id: expect.any(String),
          active: true,
          signingSecret: expect.any(String),
        }),
      );
      expect(String(rejected?.body?.message ?? "")).toContain(
        "active endpoint limit reached",
      );

      createdEndpointId = created?.body?.id as string | undefined;
      expect(
        await prisma.clientWebhookEndpoint.count({
          where: { tenantId, active: true },
        }),
      ).toBe(2);
    } finally {
      if (createdEndpointId) {
        await prisma.clientWebhookEndpoint.delete({
          where: { id: createdEndpointId },
        });
      }
      if (previousActiveCap === undefined) {
        delete process.env.CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT;
      } else {
        process.env.CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT =
          previousActiveCap;
      }
      if (previousTotalCap === undefined) {
        delete process.env.CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT;
      } else {
        process.env.CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT =
          previousTotalCap;
      }
    }
  });

  it("returns the signing secret once and never exposes stored secret material", async () => {
    const list = await request(app.getHttpServer())
      .get("/api/v1/client-webhooks")
      .set("X-API-Key", apiKey)
      .expect(200);

    expect(list.body).toEqual([
      expect.objectContaining({
        id: endpointId,
        name: "integration receiver",
        active: true,
        events: [ClientWebhookEventType.MESSAGE_SUBMITTED],
      }),
    ]);

    const serialized = JSON.stringify(list.body);
    expect(serialized).not.toContain(signingSecret);
    expect(serialized).not.toContain("secretCiphertext");
    expect(serialized).not.toContain("secretIv");
    expect(serialized).not.toContain("secretTag");
  });

  it("delivers message.submitted through the real worker with an exact raw-body HMAC", async () => {
    receiverStatus = 204;
    const initialCalls = webhookCalls.length;

    const accepted = await request(app.getHttpServer())
      .post("/api/v1/messages")
      .set("X-API-Key", apiKey)
      .set("Idempotency-Key", `webhook-success-${Date.now()}`)
      .send({
        to: `+${PHONE}`,
        type: "TEXT",
        payload: { body: "Client webhook success integration" },
      })
      .expect(202);

    const persisted = await waitUntil(
      async () => {
        const message = await prisma.message.findUnique({
          where: { id: accepted.body.messageId as string },
        });
        return message?.status === MessageStatus.SUBMITTED
          ? message
          : undefined;
      },
      "message submission",
    );
    expect(persisted.providerMessageId).not.toBeNull();

    const call = await waitUntil(
      async () => {
        const matches = webhookCalls
          .slice(initialCalls)
          .filter((entry) => {
            try {
              const body = JSON.parse(entry.rawBody) as { id?: string };
              return body.id === persisted.providerMessageId;
            } catch {
              return false;
            }
          });
        return matches[0];
      },
      "signed client webhook call",
    );

    const envelope = JSON.parse(call.rawBody) as {
      version: number;
      id: string;
      type: string;
      createdAt: string;
      data: Record<string, unknown>;
    };
    expect(envelope).toEqual(
      expect.objectContaining({
        version: 1,
        id: persisted.providerMessageId,
        type: ClientWebhookEventType.MESSAGE_SUBMITTED,
        data: expect.objectContaining({
          messageId: persisted.id,
          providerMessageId: persisted.providerMessageId,
        }),
      }),
    );

    const timestamp = String(
      call.headers["x-apiwhatsapp-webhook-timestamp"],
    );
    const signature = String(
      call.headers["x-apiwhatsapp-webhook-signature"],
    );
    const expectedSignature =
      "v1="
      + createHmac("sha256", signingSecret)
        .update(`${timestamp}.${call.rawBody}`)
        .digest("hex");

    expect(signature).toBe(expectedSignature);
    expect(call.headers["x-apiwhatsapp-webhook-event"]).toBe(
      ClientWebhookEventType.MESSAGE_SUBMITTED,
    );

    const delivery = await waitUntil(
      async () => {
        const row = await prisma.clientWebhookDelivery.findFirst({
          where: {
            tenantId,
            endpointId,
            sourceEventKey: persisted.providerMessageId!,
          },
        });
        return row?.deliveredAt ? row : undefined;
      },
      "durable client webhook delivered state",
    );
    expect(delivery.responseStatus).toBe(204);
    expect(call.headers["x-apiwhatsapp-webhook-id"]).toBe(delivery.id);
  });

  it("terminally fails a 400 response, exposes safe metadata, and redrives successfully", async () => {
    receiverStatus = 400;
    const initialCalls = webhookCalls.length;

    const accepted = await request(app.getHttpServer())
      .post("/api/v1/messages")
      .set("X-API-Key", apiKey)
      .set("Idempotency-Key", `webhook-redrive-${Date.now()}`)
      .send({
        to: `+${PHONE}`,
        type: "TEXT",
        payload: { body: "Client webhook redrive integration" },
      })
      .expect(202);

    const persisted = await waitUntil(
      async () => {
        const message = await prisma.message.findUnique({
          where: { id: accepted.body.messageId as string },
        });
        return message?.status === MessageStatus.SUBMITTED
          ? message
          : undefined;
      },
      "redrive message submission",
    );

    const failed = await waitUntil(
      async () => {
        const row = await prisma.clientWebhookDelivery.findFirst({
          where: {
            tenantId,
            endpointId,
            sourceEventKey: persisted.providerMessageId!,
          },
        });
        return row?.failedAt ? row : undefined;
      },
      "terminal client webhook failure",
    );
    expect(failed.responseStatus).toBe(400);
    expect(failed.attemptCount).toBe(1);
    const capturedSigningSecretVersion = failed.signingSecretVersion;
    expect(capturedSigningSecretVersion).toBe(1);

    const failedAttempts = await request(app.getHttpServer())
      .get(`/api/v1/client-webhook-deliveries/${failed.id}/attempts`)
      .query({ limit: 25 })
      .set("X-API-Key", apiKey)
      .expect(200);
    expect(failedAttempts.body.items).toEqual([
      expect.objectContaining({
        redriveSequence: 0,
        attemptNumber: 1,
        outcome: "FAILED_TERMINAL",
        responseStatus: 400,
      }),
    ]);
    const failedAttemptsJson = JSON.stringify(failedAttempts.body);
    expect(failedAttemptsJson).not.toContain("payload");
    expect(failedAttemptsJson).not.toContain(signingSecret);
    expect(failedAttemptsJson).not.toContain("secretCiphertext");

    const degradedHealth = await request(app.getHttpServer())
      .get(`/api/v1/client-webhooks/${endpointId}/health`)
      .set("X-API-Key", apiKey)
      .expect(200);
    expect(degradedHealth.body).toEqual(
      expect.objectContaining({
        endpointId,
        status: "DEGRADED",
        failed24h: expect.any(Number),
        lastFailedAt: expect.any(String),
      }),
    );
    expect(degradedHealth.body.failed24h).toBeGreaterThanOrEqual(1);

    await request(app.getHttpServer())
      .get("/api/health/ready")
      .expect(200);

    const failedList = await request(app.getHttpServer())
      .get("/api/v1/client-webhook-deliveries")
      .query({ status: "FAILED", endpointId })
      .set("X-API-Key", apiKey)
      .expect(200);

    const listed = failedList.body.items.find(
      (item: { id?: string }) => item.id === failed.id,
    );
    expect(listed).toEqual(
      expect.objectContaining({
        id: failed.id,
        state: "FAILED",
        responseStatus: 400,
      }),
    );
    const safeList = JSON.stringify(failedList.body);
    expect(safeList).not.toContain("payload");
    expect(safeList).not.toContain("secretCiphertext");
    expect(safeList).not.toContain("secretIv");
    expect(safeList).not.toContain("secretTag");

    receiverStatus = 204;
    const redrive = await request(app.getHttpServer())
      .post(`/api/v1/client-webhook-deliveries/${failed.id}/redrive`)
      .set("X-API-Key", apiKey)
      .expect(201);

    expect(redrive.body).toEqual(
      expect.objectContaining({
        id: failed.id,
        state: "PENDING",
        attemptCount: 0,
        responseStatus: null,
        failedAt: null,
      }),
    );

    const delivered = await waitUntil(
      async () => {
        const row = await prisma.clientWebhookDelivery.findUnique({
          where: { id: failed.id },
        });
        return row?.deliveredAt ? row : undefined;
      },
      "redriven client webhook delivery",
    );
    expect(delivered.responseStatus).toBe(204);
    expect(delivered.attemptCount).toBe(1);
    expect(delivered.signingSecretVersion).toBe(
      capturedSigningSecretVersion,
    );

    const redrivenAttempts = await request(app.getHttpServer())
      .get(`/api/v1/client-webhook-deliveries/${failed.id}/attempts`)
      .query({ limit: 25 })
      .set("X-API-Key", apiKey)
      .expect(200);
    expect(redrivenAttempts.body.items).toEqual([
      expect.objectContaining({
        redriveSequence: 1,
        attemptNumber: 1,
        outcome: "SUCCESS",
        responseStatus: 204,
      }),
      expect.objectContaining({
        redriveSequence: 0,
        attemptNumber: 1,
        outcome: "FAILED_TERMINAL",
        responseStatus: 400,
      }),
    ]);

    const recoveredHealth = await request(app.getHttpServer())
      .get(`/api/v1/client-webhooks/${endpointId}/health`)
      .set("X-API-Key", apiKey)
      .expect(200);
    expect(recoveredHealth.body).toEqual(
      expect.objectContaining({
        endpointId,
        status: "HEALTHY",
        failed24h: expect.any(Number),
        lastFailedAt: expect.any(String),
        lastDeliveredAt: expect.any(String),
      }),
    );
    expect(recoveredHealth.body.failed24h).toBeGreaterThanOrEqual(1);
    expect(
      Date.parse(recoveredHealth.body.lastDeliveredAt as string),
    ).toBeGreaterThan(
      Date.parse(recoveredHealth.body.lastFailedAt as string),
    );

    const operations = await request(app.getHttpServer())
      .get("/api/v1/operations/snapshot")
      .set("X-API-Key", apiKey)
      .expect(200);
    expect(operations.body.clientWebhooks).toEqual(
      expect.objectContaining({
        endpointsTotal: 1,
        activeEndpoints: 1,
        delivered: expect.any(Number),
        lastFailedAt: expect.any(String),
        endpointsWithFailures24h: expect.any(Number),
      }),
    );
    expect(
      operations.body.clientWebhooks.endpointsWithFailures24h,
    ).toBeGreaterThanOrEqual(1);

    const relatedCalls = webhookCalls.slice(initialCalls).filter((entry) => {
      try {
        const body = JSON.parse(entry.rawBody) as { id?: string };
        return body.id === persisted.providerMessageId;
      } catch {
        return false;
      }
    });
    expect(relatedCalls.map((entry) => entry.responseStatus)).toEqual([
      400,
      204,
    ]);

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: {
        tenantId,
        action: "client_webhook.delivery_redriven",
        entityId: failed.id,
      },
      orderBy: { createdAt: "desc" },
    });
    const auditJson = JSON.stringify(audit.metadata);
    expect(auditJson).toContain(endpointId);
    expect(auditJson).not.toContain("payload");
    expect(auditJson).not.toContain("secret");
    expect(auditJson).not.toContain(signingSecret);
  });

  it("preserves pre-ledger terminal failure evidence without requiring an attempt backfill", async () => {
    const legacyEndpoint = await request(app.getHttpServer())
      .post("/api/v1/client-webhooks")
      .set("X-API-Key", apiKey)
      .send({
        name: `legacy-failure-${Date.now()}`,
        url: "http://127.0.0.1:65533/legacy-webhook",
        events: [ClientWebhookEventType.MESSAGE_SUBMITTED],
      })
      .expect(201);
    const legacyEndpointId = legacyEndpoint.body.id as string;
    const failedAt = new Date();

    try {
      const legacyDelivery = await prisma.clientWebhookDelivery.create({
        data: {
          tenantId,
          endpointId: legacyEndpointId,
          eventType: ClientWebhookEventType.MESSAGE_SUBMITTED,
          sourceEventKey: `legacy-failure-${Date.now()}`,
          payload: {
          version: 1,
            version: 1,
            id: "legacy-failure",
            type: ClientWebhookEventType.MESSAGE_SUBMITTED,
            createdAt: failedAt.toISOString(),
            data: { certification: "pre-ledger-failure" },
          },
          attemptCount: 1,
          failedAt,
          responseStatus: 400,
          lastError: "Legacy terminal failure",
        },
      });

      expect(
        await prisma.clientWebhookDeliveryAttempt.count({
          where: { deliveryId: legacyDelivery.id },
        }),
      ).toBe(0);

      const health = await request(app.getHttpServer())
        .get(`/api/v1/client-webhooks/${legacyEndpointId}/health`)
        .set("X-API-Key", apiKey)
        .expect(200);

      expect(health.body).toEqual(
        expect.objectContaining({
          endpointId: legacyEndpointId,
          status: "DEGRADED",
          failed: 1,
          failed24h: 1,
          lastFailedAt: expect.any(String),
        }),
      );
      expect(
        Math.abs(Date.parse(health.body.lastFailedAt as string) - failedAt.getTime()),
      ).toBeLessThan(2000);

      const attempts = await request(app.getHttpServer())
        .get(`/api/v1/client-webhook-deliveries/${legacyDelivery.id}/attempts`)
        .set("X-API-Key", apiKey)
        .expect(200);
      expect(attempts.body.items).toEqual([]);

      await request(app.getHttpServer())
        .post(`/api/v1/client-webhook-deliveries/${legacyDelivery.id}/redrive`)
        .set("X-API-Key", apiKey)
        .expect(201);

      const backfilledFailure = await waitUntil(
        async () =>
          prisma.clientWebhookDeliveryAttempt.findFirst({
            where: {
              deliveryId: legacyDelivery.id,
              redriveSequence: 0,
              attemptNumber: 1,
              outcome: "FAILED_TERMINAL",
            },
          }).then((row) => row ?? undefined),
        "legacy terminal failure backfill before redrive reset",
      );
      expect(backfilledFailure).toEqual(
        expect.objectContaining({
          deliveryId: legacyDelivery.id,
          redriveSequence: 0,
          attemptNumber: 1,
          outcome: "FAILED_TERMINAL",
          durationMs: 0,
          responseStatus: 400,
          errorSummary: "Legacy terminal failure",
        }),
      );
      expect(backfilledFailure.completedAt.getTime()).toBe(
        backfilledFailure.startedAt.getTime(),
      );

      const healthAfterRedrive = await request(app.getHttpServer())
        .get(`/api/v1/client-webhooks/${legacyEndpointId}/health`)
        .set("X-API-Key", apiKey)
        .expect(200);
      expect(healthAfterRedrive.body.status).toBe("DEGRADED");
      expect(healthAfterRedrive.body.lastFailedAt).toEqual(
        expect.any(String),
      );

      const operations = await request(app.getHttpServer())
        .get("/api/v1/operations/snapshot")
        .set("X-API-Key", apiKey)
        .expect(200);
      expect(
        operations.body.clientWebhooks.endpointsWithFailures24h,
      ).toBeGreaterThanOrEqual(1);
      expect(operations.body.clientWebhooks.lastFailedAt).toEqual(
        expect.any(String),
      );
    } finally {
      await prisma.clientWebhookEndpoint.delete({
        where: { id: legacyEndpointId },
      });
    }
  });

  it("keeps pre-rotation deliveries on their captured secret and uses the new secret afterward", async () => {
    receiverStatus = 204;
    const beforeRotation = await prisma.clientWebhookEndpoint.findUniqueOrThrow({
      where: { id: endpointId },
      select: { secretVersion: true },
    });
    expect(beforeRotation.secretVersion).toBe(1);

    const preRotationKey = `rotation-pre-${Date.now()}`;
    const preRotationDelivery = await prisma.clientWebhookDelivery.create({
      data: {
        tenantId,
        endpointId,
        eventType: ClientWebhookEventType.MESSAGE_SUBMITTED,
        sourceEventKey: preRotationKey,
        signingSecretVersion: beforeRotation.secretVersion,
        nextAttemptAt: new Date(Date.now() + 60 * 60 * 1000),
        payload: {
          version: 1,
            version: 1,
          id: preRotationKey,
          type: ClientWebhookEventType.MESSAGE_SUBMITTED,
          createdAt: new Date().toISOString(),
          data: { certification: "pre-rotation" },
        },
      },
    });

    const rotated = await request(app.getHttpServer())
      .post(`/api/v1/client-webhooks/${endpointId}/rotate-secret`)
      .set("X-API-Key", apiKey)
      .expect(201);

    const rotatedSigningSecret = rotated.body.signingSecret as string;
    expect(rotatedSigningSecret).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(rotatedSigningSecret).not.toBe(signingSecret);

    const afterRotation =
      await prisma.clientWebhookEndpoint.findUniqueOrThrow({
        where: { id: endpointId },
        select: { secretVersion: true },
      });
    expect(afterRotation.secretVersion).toBe(2);

    const archived = await prisma.clientWebhookSigningSecret.findUniqueOrThrow({
      where: {
        endpointId_version: {
          endpointId,
          version: beforeRotation.secretVersion,
        },
      },
      select: {
        version: true,
        secretCiphertext: true,
        secretIv: true,
        secretTag: true,
      },
    });
    expect(archived.version).toBe(1);
    expect(JSON.stringify(archived)).not.toContain(signingSecret);

    const preCallStart = webhookCalls.length;
    await prisma.clientWebhookDelivery.update({
      where: { id: preRotationDelivery.id },
      data: { nextAttemptAt: new Date() },
    });

    const preCall = await waitUntil(
      async () =>
        webhookCalls.slice(preCallStart).find((entry) => {
          try {
            return (
              (JSON.parse(entry.rawBody) as { id?: string }).id
              === preRotationKey
            );
          } catch {
            return false;
          }
        }),
      "pre-rotation generation delivery",
    );

    const preTimestamp = String(
      preCall.headers["x-apiwhatsapp-webhook-timestamp"],
    );
    const preSignature = String(
      preCall.headers["x-apiwhatsapp-webhook-signature"],
    );
    const expectedOldSignature =
      "v1="
      + createHmac("sha256", signingSecret)
        .update(`${preTimestamp}.${preCall.rawBody}`)
        .digest("hex");
    const wrongNewSignature =
      "v1="
      + createHmac("sha256", rotatedSigningSecret)
        .update(`${preTimestamp}.${preCall.rawBody}`)
        .digest("hex");

    expect(preSignature).toBe(expectedOldSignature);
    expect(preSignature).not.toBe(wrongNewSignature);

    const persistedPre = await waitUntil(
      async () => {
        const row = await prisma.clientWebhookDelivery.findUnique({
          where: { id: preRotationDelivery.id },
        });
        return row?.deliveredAt ? row : undefined;
      },
      "pre-rotation delivery completion",
    );
    expect(persistedPre.signingSecretVersion).toBe(1);

    const postCallStart = webhookCalls.length;
    const postAccepted = await request(app.getHttpServer())
      .post("/api/v1/messages")
      .set("X-API-Key", apiKey)
      .set("Idempotency-Key", `rotation-post-${Date.now()}`)
      .send({
        to: `+${PHONE}`,
        type: "TEXT",
        payload: { body: "Client webhook post-rotation integration" },
      })
      .expect(202);

    const postMessage = await waitUntil(
      async () => {
        const message = await prisma.message.findUnique({
          where: { id: postAccepted.body.messageId as string },
        });
        return message?.status === MessageStatus.SUBMITTED
          && message.providerMessageId
          ? message
          : undefined;
      },
      "post-rotation message submission",
    );

    const postCall = await waitUntil(
      async () =>
        webhookCalls.slice(postCallStart).find((entry) => {
          try {
            return (
              (JSON.parse(entry.rawBody) as { id?: string }).id
              === postMessage.providerMessageId
            );
          } catch {
            return false;
          }
        }),
      "post-rotation generation delivery",
    );

    const postTimestamp = String(
      postCall.headers["x-apiwhatsapp-webhook-timestamp"],
    );
    const postSignature = String(
      postCall.headers["x-apiwhatsapp-webhook-signature"],
    );
    const expectedNewSignature =
      "v1="
      + createHmac("sha256", rotatedSigningSecret)
        .update(`${postTimestamp}.${postCall.rawBody}`)
        .digest("hex");

    expect(postSignature).toBe(expectedNewSignature);

    const persistedPost = await waitUntil(
      async () => {
        const row = await prisma.clientWebhookDelivery.findFirst({
          where: {
            tenantId,
            endpointId,
            eventType: ClientWebhookEventType.MESSAGE_SUBMITTED,
            sourceEventKey: postMessage.providerMessageId!,
          },
        });
        return row?.deliveredAt ? row : undefined;
      },
      "post-rotation delivery completion",
    );
    expect(persistedPost.signingSecretVersion).toBe(2);
    expect(persistedPost.sourceEventKey).toBe(postMessage.providerMessageId);
  });
});
