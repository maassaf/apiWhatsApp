import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE_PREFIX = "v1=";

export function signClientWebhook(secret: string, timestamp: string, body: string): string {
  const digest = createHmac("sha256", secret)
    .update(timestamp)
    .update(".")
    .update(body)
    .digest("hex");

  return `${SIGNATURE_PREFIX}${digest}`;
}

export function verifyClientWebhookSignature(
  secret: string,
  timestamp: string,
  body: string,
  signature: string,
): boolean {
  if (!signature.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }

  const expected = Buffer.from(signClientWebhook(secret, timestamp, body), "utf8");
  const actual = Buffer.from(signature, "utf8");

  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
