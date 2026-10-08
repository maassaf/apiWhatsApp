import { jest } from "@jest/globals";
import { ApiScope } from "../src/auth/auth.constants.js";
import {
  ClientWebhookDeliveriesController,
} from "../src/client-webhooks/client-webhook-deliveries.controller.js";

describe("ClientWebhookDeliveriesController", () => {
  const list = jest.fn();
  const listAttempts = jest.fn();
  const redrive = jest.fn();
  const controller = new ClientWebhookDeliveriesController({
    list,
    listAttempts,
    redrive,
  } as never);

  const principal = {
    tenantId: "123e4567-e89b-12d3-a456-426614174000",
    apiKeyId: "1dd2cc1d-c7c8-4822-ab16-29700ee9d3d4",
    scopes: [
      ApiScope.CLIENT_WEBHOOKS_READ,
      ApiScope.CLIENT_WEBHOOKS_WRITE,
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("passes only the authenticated tenant to delivery listing", async () => {
    list.mockResolvedValue({ items: [], nextCursor: null });
    const query = { status: "all" as const, limit: 50 };

    await controller.list(principal, query);

    expect(list).toHaveBeenCalledWith(principal.tenantId, query);
  });

  it("passes only the authenticated tenant to attempt-history listing", async () => {
    listAttempts.mockResolvedValue({ items: [] });
    const deliveryId = "36c0d948-7360-4c15-91ea-0ab9f5bb7567";
    const query = { limit: 25 };

    await controller.listAttempts(principal, deliveryId, query);

    expect(listAttempts).toHaveBeenCalledWith(
      principal.tenantId,
      deliveryId,
      query,
    );
  });

  it("passes redrive audit context without accepting tenant identity from input", async () => {
    redrive.mockResolvedValue({ id: "delivery-1" });
    const request = {
      get: jest.fn().mockReturnValue("test-agent"),
      ip: "203.0.113.11",
      socket: {},
    } as never;

    await controller.redrive(
      principal,
      "36c0d948-7360-4c15-91ea-0ab9f5bb7567",
      request,
    );

    expect(redrive).toHaveBeenCalledWith(
      principal,
      "36c0d948-7360-4c15-91ea-0ab9f5bb7567",
      {
        ipAddress: "203.0.113.11",
        userAgent: "test-agent",
      },
    );
  });
});
