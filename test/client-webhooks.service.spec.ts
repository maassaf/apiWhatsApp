import { jest } from "@jest/globals";
import {
  BadRequestException,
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
  const retiredSecretCreate = jest.fn();
  const queryRaw = jest.fn();
  const auditCreate = jest.fn();
  const transaction = jest.fn();

  const transactionClient = {
    clientWebhookEndpoint: {
      create: endpointCreate,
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
    $transaction: transaction,
  };

  const generateSigningSecret = jest.fn();
  const encrypt = jest.fn();
  const secrets = {
    generateSigningSecret,
    encrypt,
  };

  const service = new ClientWebhooksService(prisma as never, secrets as never);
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
    queryRaw.mockResolvedValue([{ locked: 1 }]);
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
