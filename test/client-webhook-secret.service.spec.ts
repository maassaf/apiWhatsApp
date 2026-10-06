import { jest } from "@jest/globals";
import { ClientWebhookSecretConfigError, ClientWebhookSecretService } from "../src/client-webhooks/client-webhook-secret.service.js";

describe("ClientWebhookSecretService", () => {
  const get = jest.fn();
  const service = new ClientWebhookSecretService({ get } as never);

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("encrypts and decrypts signing secrets with AES-256-GCM", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    get.mockReturnValue(key);

    const encrypted = service.encrypt("secret-value");

    expect(encrypted.secretCiphertext).not.toContain("secret-value");
    expect(encrypted.secretIv).toBeTruthy();
    expect(encrypted.secretTag).toBeTruthy();
    expect(service.decrypt(encrypted)).toBe("secret-value");
  });

  it("generates high-entropy URL-safe signing secrets", () => {
    const first = service.generateSigningSecret();
    const second = service.generateSigningSecret();

    expect(first).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(second).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(second).not.toBe(first);
  });

  it("fails closed when the master encryption key is missing", () => {
    get.mockReturnValue(undefined);

    expect(() => service.encrypt("secret-value")).toThrow(
      ClientWebhookSecretConfigError,
    );
  });

  it("rejects a master encryption key that is not exactly 32 bytes", () => {
    get.mockReturnValue(Buffer.alloc(16, 3).toString("base64"));

    expect(() => service.encrypt("secret-value")).toThrow(
      "base64-encoded 32-byte key",
    );
  });
});
