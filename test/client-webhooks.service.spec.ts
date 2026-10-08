import { jest } from "@jest/globals";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ClientWebhookSecretConfigError } from "../src/client-webhooks/client-webhook-secret.service.js";
import { ClientWebhookEventType } from "../src/client-webhooks/client-webhook.types.js";
import { ClientWebhooksService } from "../src/client-webhooks/client-webhooks.service.js";
import { ApiScope } from "../src/auth/auth.constants.js";

describe("ClientWebhooksService", () => {
  const endpointCreate = jest.fn();
  const endpointFindMany = jest.fn();
  const endpointFindFirst = jest.fn();
  const endpointUpdate = jest.fn();
  const endpointCount = jest.fn();
  const retiredSecretCreate = jest.fn();
  const auditCreate = jest.fn();
  const queryRaw = jest.fn();
  const transaction = jest.fn();

  const transactionClient = {
    clientWebhookEndpoint: {
      create: endpointCreate,
      count: endpointCount,
      findFirst: endpointFindFirst,
      update: endpointUpdate,
    },
    clientWebhookSigningSecret: {
      create: retiredSecretCreate,
    },
    $queryRaw: queryRaw,
    auditLog: { create: auditCreate },
  };

  const prisma = {
    clientWebhookEndpoint: {
      findMany: endpointFindMany,
      findFirst: endpointFindFirst,
    },
    $queryRaw: queryRaw,
    $transaction: transaction,
  };

  const generateSigningSecret = jest.fn();
  const encrypt = jest.fn();
  const secrets = {
    generateSigningSecret,
    encrypt,
  };
  const configGet = jest.fn();

  const service = new ClientWebhooksService(
    prisma as never,
    secrets as never,
    { get: configGet } as never,
  );
  const principal = {
    tenantId: "123e4567-e89b-12d3-a456-426614174000",
    apiKeyId: "1dd2cc1d-c7c8-4822-ab16-29700ee9d3d4",
    scopes: [
      ApiScope.CLIENT_WEBHOOKS_READ,
      ApiScope.CLIENT_WEBHOOKS_WRITE,
    ],
  };

  const endpoint = {
    id: "36c0d948-7360-4c15-91ea-0ab9f5bb7567",
    tenantId: principal.tenantId,
    name: "CRM",
    url: "https://hooks.example.com/whatsapp",
    events: [
      ClientWebhookEventType.MESSAGE_DELIVERED,
      ClientWebhookEventType.MESSAGE_RECEIVED,
    ],
    active: true,
    secretCiphertext: "ciphertext",
    secretIv: "iv",
    secretTag: "tag",
    secretVersion: 1,
    createdAt: new Date("2026-10-06T00:00:00.000Z"),
    updatedAt: new Date("2026-10-06T00:00:00.000Z"),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    queryRaw.mockResolvedValue([]);
    endpointCount.mockResolvedValue(0);
    configGet.mockReturnValue(undefined);
    retiredSecretCreate.mockResolvedValue({});
    transaction.mockImplementation(
      async (callback: (client: typeof transactionClient) => Promise<unknown>) =>
        callback(transactionClient),
    );
    generateSigningSecret.mockReturnValue("one-time-signing-secret");
    encrypt.mockReturnValue({
      secretCiphertext: "ciphertext",
      secretIv: "iv",
      secretTag: "tag",
    });
    auditCreate.mockResolvedValue({});
  });

  it("creates a tenant endpoint, returns the secret once and keeps it out of audit metadata", async () => {
    endpointCreate.mockResolvedValue(endpoint);

    const result = await service.create(
      principal,
      {
        name: " CRM ",
        url: "https://hooks.example.com/whatsapp",
        events: [
          ClientWebhookEventType.MESSAGE_RECEIVED,
          ClientWebhookEventType.MESSAGE_DELIVERED,
        ],
      },
      { ipAddress: "203.0.113.10", userAgent: "test-agent" },
    );

    expect(endpointCreate).toHaveBeenCalledWith({
      data: {
        tenantId: principal.tenantId,
        name: "CRM",
        url: "https://hooks.example.com/whatsapp",
        events: [
          ClientWebhookEventType.MESSAGE_DELIVERED,
          ClientWebhookEventType.MESSAGE_RECEIVED,
        ],
        secretCiphertext: "ciphertext",
        secretIv: "iv",
        secretTag: "tag",
      },
    });
    expect(result).toEqual(
      expect.objectContaining({
        id: endpoint.id,
        name: "CRM",
        signingSecret: "one-time-signing-secret",
      }),
    );
    expect(result).not.toHaveProperty("secretCiphertext");

    const auditPayload = JSON.stringify(auditCreate.mock.calls[0]?.[0]);
    expect(auditPayload).toContain("client_webhook.created");
    expect(auditPayload).not.toContain("one-time-signing-secret");
    expect(auditPayload).not.toContain("ciphertext");
  });

  it("serializes endpoint creation and rejects the tenant at the active fanout cap", async () => {
    configGet.mockImplementation((name: string) => {
      if (name === "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT") return "25";
      if (name === "CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT") return "100";
      return undefined;
    });
    endpointCount
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(25);

    await expect(
      service.create(principal, {
        name: "Overflow",
        url: "https://overflow.example.com/webhook",
        events: [ClientWebhookEventType.MESSAGE_RECEIVED],
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(endpointCount).toHaveBeenNthCalledWith(1, {
      where: { tenantId: principal.tenantId },
    });
    expect(endpointCount).toHaveBeenNthCalledWith(2, {
      where: { tenantId: principal.tenantId, active: true },
    });
    expect(
      queryRaw.mock.invocationCallOrder[0],
    ).toBeLessThan(endpointCount.mock.invocationCallOrder[0]!);
    expect(endpointCreate).not.toHaveBeenCalled();
  });

  it("rejects endpoint creation at the total stored-configuration cap even when active capacity remains", async () => {
    configGet.mockImplementation((name: string) => {
      if (name === "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT") return "25";
      if (name === "CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT") return "100";
      return undefined;
    });
    endpointCount
      .mockResolvedValueOnce(100)
      .mockResolvedValueOnce(10);

    await expect(
      service.create(principal, {
        name: "Stored overflow",
        url: "https://stored-overflow.example.com/webhook",
        events: [ClientWebhookEventType.MESSAGE_RECEIVED],
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(endpointCreate).not.toHaveBeenCalled();
  });

  it("serializes reactivation and rejects it when the active endpoint cap is already full", async () => {
    configGet.mockImplementation((name: string) =>
      name === "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT"
        ? "25"
        : undefined,
    );
    endpointFindFirst.mockResolvedValue({
      ...endpoint,
      active: false,
    });
    endpointCount.mockResolvedValue(25);

    await expect(
      service.update(
        principal,
        endpoint.id,
        { active: true },
        {},
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(endpointCount).toHaveBeenCalledWith({
      where: {
        tenantId: principal.tenantId,
        active: true,
        id: { not: endpoint.id },
      },
    });
    expect(endpointUpdate).not.toHaveBeenCalled();
  });

  it("does not falsely consume capacity when the same endpoint was concurrently reactivated", async () => {
    configGet.mockImplementation((name: string) =>
      name === "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT"
        ? "25"
        : undefined,
    );
    endpointFindFirst.mockResolvedValue({
      ...endpoint,
      active: false,
    });
    endpointCount.mockResolvedValue(24);
    endpointUpdate.mockResolvedValue({
      ...endpoint,
      active: true,
    });

    await expect(
      service.update(
        principal,
        endpoint.id,
        { active: true },
        {},
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        id: endpoint.id,
        active: true,
      }),
    );

    expect(endpointCount).toHaveBeenCalledWith({
      where: {
        tenantId: principal.tenantId,
        active: true,
        id: { not: endpoint.id },
      },
    });
    expect(endpointUpdate).toHaveBeenCalledWith({
      where: { id: endpoint.id },
      data: {
        name: undefined,
        url: undefined,
        events: undefined,
        active: true,
      },
    });
  });

  it("fails closed when the active endpoint cap exceeds the total endpoint cap", async () => {
    configGet.mockImplementation((name: string) => {
      if (name === "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT") return "50";
      if (name === "CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT") return "25";
      return undefined;
    });

    await expect(
      service.create(principal, {
        name: "Invalid relationship",
        url: "https://hooks.example.com/invalid-relationship",
        events: [ClientWebhookEventType.MESSAGE_RECEIVED],
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(transaction).not.toHaveBeenCalled();
    expect(endpointCreate).not.toHaveBeenCalled();
  });

  it("fails closed on an invalid endpoint-cap configuration before persistence", async () => {
    configGet.mockImplementation((name: string) =>
      name === "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT" ? "101" : undefined,
    );

    await expect(
      service.create(principal, {
        name: "Invalid cap",
        url: "https://hooks.example.com/invalid-cap",
        events: [ClientWebhookEventType.MESSAGE_RECEIVED],
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(transaction).not.toHaveBeenCalled();
    expect(endpointCreate).not.toHaveBeenCalled();
  });

  it("uses default endpoint caps when configured values are blank", async () => {
    configGet.mockImplementation((name: string) => {
      if (
        name === "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT"
        || name === "CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT"
      ) {
        return "   ";
      }
      return undefined;
    });
    endpointCount
      .mockResolvedValueOnce(24)
      .mockResolvedValueOnce(24);
    endpointCreate.mockResolvedValue(endpoint);

    await expect(
      service.create(principal, {
        name: "Default cap",
        url: "https://hooks.example.com/default-cap",
        events: [ClientWebhookEventType.MESSAGE_RECEIVED],
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        id: endpoint.id,
        signingSecret: "one-time-signing-secret",
      }),
    );

    expect(endpointCreate).toHaveBeenCalledTimes(1);
  });

  it("lists only the requested tenant with a secret-free projection", async () => {
    endpointFindMany.mockResolvedValue([]);

    await service.list(principal.tenantId);

    expect(endpointFindMany).toHaveBeenCalledWith({
      where: { tenantId: principal.tenantId },
      orderBy: [
        { active: "desc" },
        { updatedAt: "desc" },
        { id: "desc" },
      ],
      select: {
        id: true,
        name: true,
        url: true,
        events: true,
        active: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  });

  it("rejects an empty patch before touching persistence", async () => {
    await expect(
      service.update(principal, endpoint.id, {}, {}),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns not found when another tenant cannot resolve an endpoint", async () => {
    endpointFindFirst.mockResolvedValue(null);

    await expect(
      service.findById("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", endpoint.id),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(endpointFindFirst).toHaveBeenCalledWith({
      where: {
        id: endpoint.id,
        tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      },
      select: expect.any(Object),
    });
  });

  it("derives healthy endpoint evidence when the latest recent outcome is successful", async () => {
    queryRaw.mockResolvedValue([
      {
        id: endpoint.id,
        active: true,
        deliveriesTotal: 12,
        pending: 2,
        due: 1,
        leased: 1,
        delivered: 8,
        failed: 2,
        failed24h: 1,
        lastDeliveredAt: new Date("2026-10-06T01:10:00.000Z"),
        lastFailedAt: new Date("2026-10-06T01:00:00.000Z"),
      },
    ]);

    const result = await service.healthEvidence(
      principal.tenantId,
      endpoint.id,
    );

    const healthSql =
      (queryRaw.mock.calls[0]?.[0] as { strings?: readonly string[] })
        .strings?.join(" ") ?? "";
    expect(healthSql).toContain('"ClientWebhookDeliveryAttempt"');
    expect(healthSql).toContain(
      "'FAILED_TERMINAL'::\"ClientWebhookDeliveryAttemptOutcome\"",
    );
    expect(healthSql).toContain('"ClientWebhookDelivery" AS legacy');
    expect(healthSql).toContain("NOT EXISTS");
    expect(healthSql).toContain('MAX(d."failedAt")');

    expect(result).toEqual({
      endpointId: endpoint.id,
      active: true,
      status: "HEALTHY",
      deliveriesTotal: 12,
      pending: 2,
      due: 1,
      leased: 1,
      delivered: 8,
      failed: 2,
      failed24h: 1,
      lastDeliveredAt: "2026-10-06T01:10:00.000Z",
      lastFailedAt: "2026-10-06T01:00:00.000Z",
      generatedAt: expect.any(String),
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(endpoint.url);
    expect(serialized).not.toContain("payload");
    expect(serialized).not.toContain("secret");
  });

  it("derives degraded endpoint evidence when a recent terminal failure is latest", async () => {
    queryRaw.mockResolvedValue([
      {
        id: endpoint.id,
        active: true,
        deliveriesTotal: 4,
        pending: 0,
        due: 0,
        leased: 0,
        delivered: 3,
        failed: 1,
        failed24h: 1,
        lastDeliveredAt: new Date("2026-10-06T00:50:00.000Z"),
        lastFailedAt: new Date("2026-10-06T01:05:00.000Z"),
      },
    ]);

    await expect(
      service.healthEvidence(principal.tenantId, endpoint.id),
    ).resolves.toEqual(
      expect.objectContaining({ status: "DEGRADED", failed24h: 1 }),
    );
  });

  it("reports NO_EVIDENCE when deliveries exist but no completed outcome exists yet", async () => {
    queryRaw.mockResolvedValue([
      {
        id: endpoint.id,
        active: true,
        deliveriesTotal: 3,
        pending: 3,
        due: 2,
        leased: 1,
        delivered: 0,
        failed: 0,
        failed24h: 0,
        lastDeliveredAt: null,
        lastFailedAt: null,
      },
    ]);

    await expect(
      service.healthEvidence(principal.tenantId, endpoint.id),
    ).resolves.toEqual(
      expect.objectContaining({
        status: "NO_EVIDENCE",
        deliveriesTotal: 3,
        pending: 3,
      }),
    );
  });

  it("keeps an unrecovered terminal failure DEGRADED after the 24-hour counter expires", async () => {
    queryRaw.mockResolvedValue([
      {
        id: endpoint.id,
        active: true,
        deliveriesTotal: 1,
        pending: 0,
        due: 0,
        leased: 0,
        delivered: 0,
        failed: 1,
        failed24h: 0,
        lastDeliveredAt: null,
        lastFailedAt: new Date("2026-10-04T01:05:00.000Z"),
      },
    ]);

    await expect(
      service.healthEvidence(principal.tenantId, endpoint.id),
    ).resolves.toEqual(
      expect.objectContaining({
        status: "DEGRADED",
        failed24h: 0,
      }),
    );
  });

  it("distinguishes inactive endpoints and active endpoints with no delivery evidence", async () => {
    queryRaw.mockResolvedValueOnce([
      {
        id: endpoint.id,
        active: false,
        deliveriesTotal: 0,
        pending: 0,
        due: 0,
        leased: 0,
        delivered: 0,
        failed: 0,
        failed24h: 0,
        lastDeliveredAt: null,
        lastFailedAt: null,
      },
    ]);

    await expect(
      service.healthEvidence(principal.tenantId, endpoint.id),
    ).resolves.toEqual(expect.objectContaining({ status: "INACTIVE" }));

    queryRaw.mockResolvedValueOnce([
      {
        id: endpoint.id,
        active: true,
        deliveriesTotal: 0,
        pending: 0,
        due: 0,
        leased: 0,
        delivered: 0,
        failed: 0,
        failed24h: 0,
        lastDeliveredAt: null,
        lastFailedAt: null,
      },
    ]);

    await expect(
      service.healthEvidence(principal.tenantId, endpoint.id),
    ).resolves.toEqual(expect.objectContaining({ status: "NO_EVIDENCE" }));
  });

  it("does not reveal health evidence for another tenant endpoint", async () => {
    queryRaw.mockResolvedValue([]);

    await expect(
      service.healthEvidence(
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        endpoint.id,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("rotates the signing secret by archiving the encrypted prior generation without audit leakage", async () => {
    endpointFindFirst.mockResolvedValue(endpoint);
    endpointUpdate.mockResolvedValue({
      ...endpoint,
      secretVersion: 2,
    });

    const result = await service.rotateSecret(principal, endpoint.id, {});

    expect(result.signingSecret).toBe("one-time-signing-secret");
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(retiredSecretCreate).toHaveBeenCalledWith({
      data: {
        tenantId: principal.tenantId,
        endpointId: endpoint.id,
        version: 1,
        secretCiphertext: "ciphertext",
        secretIv: "iv",
        secretTag: "tag",
        retiredAt: expect.any(Date),
      },
    });
    expect(endpointUpdate).toHaveBeenCalledWith({
      where: { id: endpoint.id },
      data: {
        secretCiphertext: "ciphertext",
        secretIv: "iv",
        secretTag: "tag",
        secretVersion: { increment: 1 },
      },
    });

    const auditPayload = JSON.stringify(auditCreate.mock.calls.at(-1)?.[0]);
    expect(auditPayload).toContain("client_webhook.secret_rotated");
    expect(auditPayload).toContain('"previousSecretVersion":1');
    expect(auditPayload).toContain('"currentSecretVersion":2');
    expect(auditPayload).not.toContain("one-time-signing-secret");
    expect(auditPayload).not.toContain("ciphertext");
  });

  it("serializes rotation before reading and archiving the current generation", async () => {
    endpointFindFirst.mockResolvedValue(endpoint);
    endpointUpdate.mockResolvedValue({
      ...endpoint,
      secretVersion: 2,
    });

    await service.rotateSecret(principal, endpoint.id, {});

    expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      endpointFindFirst.mock.invocationCallOrder[0]!,
    );
    expect(endpointFindFirst.mock.invocationCallOrder[0]).toBeLessThan(
      retiredSecretCreate.mock.invocationCallOrder[0]!,
    );
    expect(retiredSecretCreate.mock.invocationCallOrder[0]).toBeLessThan(
      endpointUpdate.mock.invocationCallOrder[0]!,
    );
  });

  it("surfaces unavailable secret configuration without persisting a partial endpoint", async () => {
    encrypt.mockImplementation(() => {
      throw new ClientWebhookSecretConfigError("missing key");
    });

    await expect(
      service.create(principal, {
        name: "CRM",
        url: "https://hooks.example.com/whatsapp",
        events: [ClientWebhookEventType.MESSAGE_RECEIVED],
      }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(transaction).not.toHaveBeenCalled();
    expect(endpointCreate).not.toHaveBeenCalled();
  });
});
