import {
  signClientWebhook,
  verifyClientWebhookSignature,
} from "../src/client-webhooks/client-webhook-signature.util.js";

describe("client webhook signatures", () => {
  it("produces a stable v1 HMAC signature over timestamp and body", () => {
    expect(
      signClientWebhook(
        "test-secret",
        "1728172800",
        '{"id":"evt_1","type":"message.received"}',
      ),
    ).toMatch(/^v1=[a-f0-9]{64}$/);
  });

  it("verifies the exact signed timestamp and body", () => {
    const secret = "test-secret";
    const timestamp = "1728172800";
    const body = '{"id":"evt_1","type":"message.received"}';
    const signature = signClientWebhook(secret, timestamp, body);

    expect(
      verifyClientWebhookSignature(secret, timestamp, body, signature),
    ).toBe(true);
    expect(
      verifyClientWebhookSignature(secret, "1728172801", body, signature),
    ).toBe(false);
    expect(
      verifyClientWebhookSignature(secret, timestamp, body + " ", signature),
    ).toBe(false);
  });

  it("rejects malformed or unsupported signature versions", () => {
    expect(
      verifyClientWebhookSignature(
        "test-secret",
        "1728172800",
        "{}",
        "v2=deadbeef",
      ),
    ).toBe(false);
    expect(
      verifyClientWebhookSignature(
        "test-secret",
        "1728172800",
        "{}",
        "not-a-signature",
      ),
    ).toBe(false);
  });
});
