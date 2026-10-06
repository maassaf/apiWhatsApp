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
  const queryRaw = jest.fn();
  const auditCreate = jest.fn();
  const transaction = jest.fn();

  const transactionClient = {
    clientWebhookEndpoint: {
      create: endpointCreate,
      count: endpointCount,
      findFirst: endpointFindFirst,
      update: endpointUpdate,
    },
    $queryRaw: queryRaw,
    auditLog: { create: auditCreate },
  };

  const prisma = {
    clientWebhookEndpoint: {
      findMany: endpointFindMany,
      findFirst: endpointFindFirst,
    },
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
    createdAt: new Date("2026-10-06T00:00:00.000Z"),
    updatedAt: new Date("2026-10-06T00:00:00.000Z"),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation(
      async (callback: (client: typeof transactionClient) => Promise<unknown>) =>
        callback(transactionClient),
    );
    endpointCount.mockResolvedValue(0);
    queryRaw.mockResolvedValue([{ locked: 1 }]);
    configGet.mockReturnValue(undefined);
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

    expect(queryRaw).toHaveBeenCalledTimes(1);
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

  it("rotates the signing secret without placing it in the audit row", async () => {
    endpointFindFirst.mockResolvedValue(endpoint);
    endpointUpdate.mockResolvedValue(endpoint);

    const result = await service.rotateSecret(principal, endpoint.id, {});

    expect(result.signingSecret).toBe("one-time-signing-secret");
    expect(endpointUpdate).toHaveBeenCalledWith({
      where: { id: endpoint.id },
      data: {
        secretCiphertext: "ciphertext",
        secretIv: "iv",
        secretTag: "tag",
      },
    });

    const auditPayload = JSON.stringify(auditCreate.mock.calls.at(-1)?.[0]);
    expect(auditPayload).toContain("client_webhook.secret_rotated");
    expect(auditPayload).not.toContain("one-time-signing-secret");
    expect(auditPayload).not.toContain("ciphertext");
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
