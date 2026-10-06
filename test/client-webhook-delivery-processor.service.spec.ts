import { jest } from "@jest/globals";
import {
  ClientWebhookDeliveryProcessorService,
} from "../src/client-webhooks/client-webhook-delivery-processor.service.js";
import {
  ClientWebhookHttpError,
} from "../src/client-webhooks/client-webhook-http.service.js";
import { signClientWebhook } from "../src/client-webhooks/client-webhook-signature.util.js";

describe("ClientWebhookDeliveryProcessorService", () => {
  const queryRaw = jest.fn();
  const endpointFindUnique = jest.fn();
  const deliveryUpdateMany = jest.fn();
  const staleParentQueryRaw = jest.fn();
  const attemptCreate = jest.fn();
  const attemptCreateMany = jest.fn();
  const retiredSecretFindUnique = jest.fn();
  const transaction = jest.fn();
  const decrypt = jest.fn();
  const httpPost = jest.fn();
  const configGet = jest.fn();

  const transactionClient = {
    clientWebhookDelivery: {
      updateMany: deliveryUpdateMany,
    },
    $queryRaw: staleParentQueryRaw,
    clientWebhookDeliveryAttempt: {
      create: attemptCreate,
      createMany: attemptCreateMany,
    },
  };

  const prisma = {
    $queryRaw: queryRaw,
    $transaction: transaction,
    clientWebhookEndpoint: { findUnique: endpointFindUnique },
    clientWebhookSigningSecret: { findUnique: retiredSecretFindUnique },
  };
  const secrets = { decrypt };
  const http = { post: httpPost };
  const config = { get: configGet };

  const service = new ClientWebhookDeliveryProcessorService(
    prisma as never,
    secrets as never,
    http as never,
    config as never,
  );

  const privateService = service as unknown as {
    claimDeliveries(batchSize: number): Promise<unknown[]>;
    processDelivery(delivery: typeof delivery): Promise<void>;
    retryDelayMs(deliveryId: string, attemptCount: number): number;
  };

  const delivery = {
    id: "11111111-1111-4111-8111-111111111111",
    tenantId: "22222222-2222-4222-8222-222222222222",
    endpointId: "33333333-3333-4333-8333-333333333333",
    eventType: "message.delivered",
    sourceEventKey: "wamid.1:DELIVERED:1700000000",
    payload: {
      id: "wamid.1:DELIVERED:1700000000",
      type: "message.delivered",
      createdAt: "2026-10-06T00:00:00.000Z",
      data: {
        messageId: "44444444-4444-4444-8444-444444444444",
      },
    },
    signingSecretVersion: 1,
    attemptCount: 1,
    redriveCount: 0,
    nextAttemptAt: new Date("2026-10-06T00:00:00.000Z"),
    processingLeaseUntil: new Date("2026-10-06T00:00:30.000Z"),
    deliveredAt: null,
    failedAt: null,
    responseStatus: null,
    lastError: null,
    createdAt: new Date("2026-10-06T00:00:00.000Z"),
    updatedAt: new Date("2026-10-06T00:00:00.000Z"),
  };

  const endpoint = {
    id: delivery.endpointId,
    tenantId: delivery.tenantId,
    url: "https://hooks.example.com/whatsapp",
    active: true,
    secretVersion: 1,
    secretCiphertext: "ciphertext",
    secretIv: "iv",
    secretTag: "tag",
  };

  beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation(
      async (
        callback: (client: typeof transactionClient) => Promise<unknown>,
      ) => callback(transactionClient),
    );
    attemptCreate.mockResolvedValue({});
    attemptCreateMany.mockResolvedValue({ count: 1 });
    configGet.mockReturnValue(undefined);
    queryRaw.mockResolvedValue([]);
    endpointFindUnique.mockResolvedValue(endpoint);
    retiredSecretFindUnique.mockResolvedValue(null);
    decrypt.mockReturnValue("signing-secret");
    httpPost.mockResolvedValue(204);
    deliveryUpdateMany.mockResolvedValue({ count: 1 });
    staleParentQueryRaw.mockResolvedValue([{ id: delivery.id }]);
  });

  it("claims pending deliveries with a lease and SKIP LOCKED semantics", async () => {
    queryRaw.mockResolvedValue([delivery]);

    await expect(privateService.claimDeliveries(25)).resolves.toEqual([
      delivery,
    ]);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = renderSql(queryRaw.mock.calls[0]?.[0]);
    expect(sql).toContain('FROM "ClientWebhookDelivery"');
    expect(sql).toContain('"deliveredAt" IS NULL');
    expect(sql).toContain('"failedAt" IS NULL');
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain('"attemptCount" = d."attemptCount" + 1');
  });

  it("refuses a lease that can expire before the HTTP timeout", async () => {
    configGet.mockImplementation((name: string) => {
      if (name === "CLIENT_WEBHOOK_PROCESSOR_LEASE_MS") return "5000";
      if (name === "CLIENT_WEBHOOK_HTTP_TIMEOUT_MS") return "10000";
      return undefined;
    });

    await expect(privateService.claimDeliveries(25)).rejects.toThrow(
      "CLIENT_WEBHOOK_PROCESSOR_LEASE_MS must be greater than CLIENT_WEBHOOK_HTTP_TIMEOUT_MS",
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("signs the exact JSON body and marks a 2xx response delivered", async () => {
    await privateService.processDelivery(delivery);

    expect(decrypt).toHaveBeenCalledWith({
      secretCiphertext: "ciphertext",
      secretIv: "iv",
      secretTag: "tag",
    });
    expect(httpPost).toHaveBeenCalledTimes(1);

    const [url, body, headers] = httpPost.mock.calls[0] as [
      string,
      string,
      Record<string, string>,
    ];

    expect(url).toBe(endpoint.url);
    expect(body).toBe(JSON.stringify(delivery.payload));
    expect(headers["X-ApiWhatsApp-Webhook-Id"]).toBe(delivery.id);
    expect(headers["X-ApiWhatsApp-Webhook-Event"]).toBe(
      delivery.eventType,
    );
    expect(headers["X-ApiWhatsApp-Webhook-Signature"]).toBe(
      signClientWebhook(
        "signing-secret",
        headers["X-ApiWhatsApp-Webhook-Timestamp"]!,
        body,
      ),
    );

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: {
        deliveredAt: expect.any(Date),
        processingLeaseUntil: null,
        responseStatus: 204,
        lastError: null,
      },
    });
    expect(attemptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: delivery.tenantId,
        endpointId: delivery.endpointId,
        deliveryId: delivery.id,
        redriveSequence: 0,
        attemptNumber: 1,
        outcome: "SUCCESS",
        startedAt: expect.any(Date),
        completedAt: expect.any(Date),
        durationMs: expect.any(Number),
        responseStatus: 204,
        errorSummary: null,
      }),
    });
  });

  it("records a stale real HTTP attempt as SUPERSEDED without changing durable state", async () => {
    deliveryUpdateMany.mockResolvedValue({ count: 0 });

    await privateService.processDelivery(delivery);

    expect(httpPost).toHaveBeenCalledTimes(1);
    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: {
        deliveredAt: expect.any(Date),
        processingLeaseUntil: null,
        responseStatus: 204,
        lastError: null,
      },
    });
    expect(attemptCreate).not.toHaveBeenCalled();
    expect(attemptCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          tenantId: delivery.tenantId,
          endpointId: delivery.endpointId,
          deliveryId: delivery.id,
          redriveSequence: delivery.redriveCount,
          attemptNumber: delivery.attemptCount,
          outcome: "SUPERSEDED",
          responseStatus: 204,
          errorSummary:
            "Lease ownership changed before outcome persistence",
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("does not persist an outcome when the claimed delivery object has no active lease", async () => {
    await privateService.processDelivery({
      ...delivery,
      processingLeaseUntil: null,
    });

    expect(httpPost).toHaveBeenCalledTimes(1);
    expect(deliveryUpdateMany).not.toHaveBeenCalled();
    expect(attemptCreate).not.toHaveBeenCalled();
    expect(attemptCreateMany).not.toHaveBeenCalled();
  });

  it("uses the retired encrypted generation captured by an older durable delivery", async () => {
    endpointFindUnique.mockResolvedValue({
      ...endpoint,
      secretVersion: 2,
      secretCiphertext: "current-ciphertext",
      secretIv: "current-iv",
      secretTag: "current-tag",
    });
    retiredSecretFindUnique.mockResolvedValue({
      tenantId: delivery.tenantId,
      secretCiphertext: "retired-ciphertext",
      secretIv: "retired-iv",
      secretTag: "retired-tag",
    });
    decrypt.mockReturnValue("retired-signing-secret");

    await privateService.processDelivery({
      ...delivery,
      signingSecretVersion: 1,
    });

    expect(retiredSecretFindUnique).toHaveBeenCalledWith({
      where: {
        endpointId_version: {
          endpointId: delivery.endpointId,
          version: 1,
        },
      },
      select: {
        tenantId: true,
        secretCiphertext: true,
        secretIv: true,
        secretTag: true,
      },
    });
    expect(decrypt).toHaveBeenCalledWith({
      secretCiphertext: "retired-ciphertext",
      secretIv: "retired-iv",
      secretTag: "retired-tag",
    });
    expect(httpPost).toHaveBeenCalledTimes(1);
    expect(attemptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        outcome: "SUCCESS",
        redriveSequence: 0,
        attemptNumber: 1,
      }),
    });
  });

  it("fails closed and records terminal attempt evidence when the captured secret generation is unavailable", async () => {
    endpointFindUnique.mockResolvedValue({
      ...endpoint,
      secretVersion: 3,
    });
    retiredSecretFindUnique.mockResolvedValue(null);

    await privateService.processDelivery({
      ...delivery,
      signingSecretVersion: 2,
    });

    expect(decrypt).not.toHaveBeenCalled();
    expect(httpPost).not.toHaveBeenCalled();
    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: expect.objectContaining({
        failedAt: expect.any(Date),
        processingLeaseUntil: null,
        lastError:
          "Client webhook signing-secret generation is unavailable",
      }),
    });
    expect(attemptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        outcome: "FAILED_TERMINAL",
        errorSummary:
          "Client webhook signing-secret generation is unavailable",
      }),
    });
  });

  it("rejects a retired generation row from another tenant before network access", async () => {
    endpointFindUnique.mockResolvedValue({
      ...endpoint,
      secretVersion: 2,
    });
    retiredSecretFindUnique.mockResolvedValue({
      tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      secretCiphertext: "other-tenant-ciphertext",
      secretIv: "other-tenant-iv",
      secretTag: "other-tenant-tag",
    });

    await privateService.processDelivery({
      ...delivery,
      signingSecretVersion: 1,
    });

    expect(decrypt).not.toHaveBeenCalled();
    expect(httpPost).not.toHaveBeenCalled();
    expect(attemptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        outcome: "FAILED_TERMINAL",
      }),
    });
  });

  it("retries 429 responses with deterministic bounded backoff", async () => {
    httpPost.mockResolvedValue(429);

    await privateService.processDelivery(delivery);

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: {
        nextAttemptAt: expect.any(Date),
        processingLeaseUntil: null,
        responseStatus: 429,
        lastError: "Client webhook returned HTTP 429",
      },
    });
    expect(attemptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        redriveSequence: 0,
        attemptNumber: 1,
        outcome: "RETRY_SCHEDULED",
        responseStatus: 429,
        errorSummary: "Client webhook returned HTTP 429",
      }),
    });

    const first = privateService.retryDelayMs(delivery.id, 1);
    const again = privateService.retryDelayMs(delivery.id, 1);
    const second = privateService.retryDelayMs(delivery.id, 2);

    expect(first).toBe(again);
    expect(first).toBeGreaterThanOrEqual(5000);
    expect(first).toBeLessThanOrEqual(6000);
    expect(second).toBeGreaterThanOrEqual(10000);
    expect(second).toBeLessThanOrEqual(11000);
  });

  it("fails terminally on non-retryable HTTP statuses", async () => {
    httpPost.mockResolvedValue(400);

    await privateService.processDelivery(delivery);

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: {
        failedAt: expect.any(Date),
        processingLeaseUntil: null,
        responseStatus: 400,
        lastError: "Client webhook returned HTTP 400",
      },
    });
    expect(attemptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        redriveSequence: 0,
        attemptNumber: 1,
        outcome: "FAILED_TERMINAL",
        responseStatus: 400,
        errorSummary: "Client webhook returned HTTP 400",
      }),
    });
  });

  it("fails without network access when the endpoint is missing or inactive", async () => {
    endpointFindUnique.mockResolvedValue(null);

    await privateService.processDelivery(delivery);

    expect(decrypt).not.toHaveBeenCalled();
    expect(httpPost).not.toHaveBeenCalled();
    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: expect.objectContaining({
        failedAt: expect.any(Date),
        processingLeaseUntil: null,
        lastError:
          "Client webhook endpoint is missing, inactive, or tenant-mismatched",
      }),
    });
  });

  it("retries retryable transport failures", async () => {
    httpPost.mockRejectedValue(
      new ClientWebhookHttpError("temporary DNS failure", true),
    );

    await privateService.processDelivery(delivery);

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: expect.objectContaining({
        nextAttemptAt: expect.any(Date),
        processingLeaseUntil: null,
        lastError: "temporary DNS failure",
      }),
    });
  });

  it("fails terminally on non-retryable transport failures", async () => {
    httpPost.mockRejectedValue(
      new ClientWebhookHttpError("blocked destination", false),
    );

    await privateService.processDelivery(delivery);

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: delivery.attemptCount,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: expect.objectContaining({
        failedAt: expect.any(Date),
        processingLeaseUntil: null,
        lastError: "blocked destination",
      }),
    });
  });

  it("never copies raw payload or signing material into attempt evidence", async () => {
    await privateService.processDelivery(delivery);

    const serialized = JSON.stringify(attemptCreate.mock.calls);
    expect(serialized).not.toContain("payload");
    expect(serialized).not.toContain("ciphertext");
    expect(serialized).not.toContain("signing-secret");
    expect(serialized).not.toContain(
      "44444444-4444-4444-8444-444444444444",
    );
  });

  it("keeps attempt evidence distinct across redrive cycles", async () => {
    await privateService.processDelivery({
      ...delivery,
      redriveCount: 3,
      attemptCount: 2,
    });

    expect(attemptCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        redriveSequence: 3,
        attemptNumber: 2,
      }),
    });
  });

  it("does not write SUPERSEDED evidence when the delivery was cascade-deleted", async () => {
    deliveryUpdateMany.mockResolvedValue({ count: 0 });
    staleParentQueryRaw.mockResolvedValue([]);

    await privateService.processDelivery(delivery);

    expect(staleParentQueryRaw).toHaveBeenCalledTimes(1);
    const staleParentSql =
      (staleParentQueryRaw.mock.calls[0]?.[0] as {
        strings?: readonly string[];
      }).strings?.join(" ") ?? "";
    expect(staleParentSql).toContain('FROM "ClientWebhookDelivery"');
    expect(staleParentSql).toContain("FOR KEY SHARE");
    expect(attemptCreate).not.toHaveBeenCalled();
    expect(attemptCreateMany).not.toHaveBeenCalled();
  });

  it("fences a stale retry result after a concurrent redrive changed the cycle", async () => {
    httpPost.mockResolvedValue(429);
    deliveryUpdateMany.mockResolvedValue({ count: 0 });
    deliveryFindUnique.mockResolvedValue({ id: delivery.id });

    await privateService.processDelivery({
      ...delivery,
      redriveCount: 2,
      attemptCount: 3,
    });

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: delivery.id,
        attemptCount: 3,
        redriveCount: 2,
        processingLeaseUntil: delivery.processingLeaseUntil,
      }),
      data: expect.objectContaining({
        processingLeaseUntil: null,
        responseStatus: 429,
      }),
    });
    expect(attemptCreate).not.toHaveBeenCalled();
    expect(attemptCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          redriveSequence: 2,
          attemptNumber: 3,
          outcome: "SUPERSEDED",
          responseStatus: 429,
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("deduplicates repeated stale completion evidence by delivery cycle and attempt", async () => {
    deliveryUpdateMany.mockResolvedValue({ count: 0 });
    deliveryFindUnique.mockResolvedValue({ id: delivery.id });

    await privateService.processDelivery(delivery);
    await privateService.processDelivery(delivery);

    expect(attemptCreate).not.toHaveBeenCalled();
    expect(attemptCreateMany).toHaveBeenCalledTimes(2);
    for (const [call] of attemptCreateMany.mock.calls) {
      expect(call).toEqual({
        data: [
          expect.objectContaining({
            deliveryId: delivery.id,
            redriveSequence: 0,
            attemptNumber: 1,
            outcome: "SUPERSEDED",
          }),
        ],
        skipDuplicates: true,
      });
    }
  });

  it("fails terminally when the configured attempt limit is exhausted", async () => {
    httpPost.mockResolvedValue(503);

    await privateService.processDelivery({
      ...delivery,
      attemptCount: 8,
    });

    expect(deliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        id: delivery.id,
        deliveredAt: null,
        failedAt: null,
        attemptCount: 8,
        redriveCount: delivery.redriveCount,
        processingLeaseUntil: delivery.processingLeaseUntil,
      },
      data: {
        failedAt: expect.any(Date),
        processingLeaseUntil: null,
        responseStatus: 503,
        lastError: "Client webhook returned HTTP 503",
      },
    });
  });
});

function renderSql(value: unknown): string {
  if (!value || typeof value !== "object") {
    return "";
  }

  const strings = (value as { strings?: readonly string[] }).strings;
  return strings?.join(" ") ?? "";
}
