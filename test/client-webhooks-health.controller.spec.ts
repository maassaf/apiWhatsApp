import { jest } from "@jest/globals";
import { ApiScope } from "../src/auth/auth.constants.js";
import { ClientWebhooksController } from "../src/client-webhooks/client-webhooks.controller.js";

describe("ClientWebhooksController health evidence", () => {
  const healthEvidence = jest.fn();
  const controller = new ClientWebhooksController({
    healthEvidence,
  } as never);

  const principal = {
    tenantId: "123e4567-e89b-12d3-a456-426614174000",
    apiKeyId: "1dd2cc1d-c7c8-4822-ab16-29700ee9d3d4",
    scopes: [ApiScope.CLIENT_WEBHOOKS_READ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("uses only authenticated tenant identity for endpoint health", async () => {
    const endpointId = "36c0d948-7360-4c15-91ea-0ab9f5bb7567";
    healthEvidence.mockResolvedValue({
      endpointId,
      status: "HEALTHY",
    });

    await controller.healthEvidence(principal, endpointId);

    expect(healthEvidence).toHaveBeenCalledWith(
      principal.tenantId,
      endpointId,
    );
  });
});
