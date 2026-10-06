import {
  ClientWebhookUrlError,
  isPublicWebhookAddress,
  normalizeClientWebhookUrl,
  webhookUrlAuditMetadata,
} from "../src/client-webhooks/client-webhook-url.util.js";

describe("client webhook URL security", () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("normalizes a public HTTPS endpoint and exposes safe audit metadata", () => {
    process.env.NODE_ENV = "production";
    const normalized = normalizeClientWebhookUrl(
      " https://hooks.example.com:8443/whatsapp?tenant=1 ",
    );

    expect(normalized).toBe(
      "https://hooks.example.com:8443/whatsapp?tenant=1",
    );
    expect(webhookUrlAuditMetadata(normalized)).toEqual({
      host: "hooks.example.com",
      port: "8443",
    });
  });

  it("requires HTTPS outside test mode", () => {
    process.env.NODE_ENV = "production";
    expect(() =>
      normalizeClientWebhookUrl("http://hooks.example.com/events"),
    ).toThrow(ClientWebhookUrlError);
  });

  it("allows loopback HTTP only in test mode for integration mocks", () => {
    process.env.NODE_ENV = "test";
    expect(normalizeClientWebhookUrl("http://127.0.0.1:4567/events")).toBe(
      "http://127.0.0.1:4567/events",
    );
  });

  it("rejects credentials, fragments and local hostnames", () => {
    process.env.NODE_ENV = "production";

    expect(() =>
      normalizeClientWebhookUrl("https://user:pass@example.com/events"),
    ).toThrow("embedded credentials");
    expect(() =>
      normalizeClientWebhookUrl("https://example.com/events#secret"),
    ).toThrow("fragment");
    expect(() =>
      normalizeClientWebhookUrl("https://localhost/events"),
    ).toThrow("local hostname");
    expect(() =>
      normalizeClientWebhookUrl("https://receiver.local/events"),
    ).toThrow("local hostname");
  });

  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "100.64.0.1",
    "169.254.10.20",
    "172.16.0.1",
    "192.168.1.1",
    "192.0.2.10",
    "198.18.0.1",
    "198.51.100.10",
    "203.0.113.10",
    "224.0.0.1",
    "::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "2001:db8::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:a00:1",
    "::ffff:100.64.0.1",
    "::ffff:6440:1",
    "::ffff:169.254.10.20",
    "::ffff:a9fe:a14",
    "::ffff:192.168.1.1",
    "::ffff:c0a8:101",
    "::ffff:203.0.113.10",
    "::ffff:cb00:710a",
    "::2",
    "64:ff9b::7f00:1",
    "64:ff9b:1::7f00:1",
    "100::1",
    "100:0:0:1::1",
    "fec0::1",
    "2001::1",
    "2001:2::1",
    "2002:7f00:1::1",
    "3fff::1",
    "3fff:abc::1",
    "5f00::1",
  ])("classifies %s as non-public", (address) => {
    expect(isPublicWebhookAddress(address)).toBe(false);
  });

  it.each([
    "8.8.8.8",
    "1.1.1.1",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "::ffff:8.8.8.8",
    "::ffff:808:808",
    "2001:4860:4860::8888",
    "3fff:1000::1",
  ])("classifies %s as public", (address) => {
    expect(isPublicWebhookAddress(address)).toBe(true);
  });

  it("rejects literal non-public IP webhook targets in production", () => {
    process.env.NODE_ENV = "production";
    expect(() =>
      normalizeClientWebhookUrl("https://10.0.0.10/events"),
    ).toThrow("non-public IP");
    expect(() =>
      normalizeClientWebhookUrl("https://[fd12:3456::1]/events"),
    ).toThrow("non-public IP");
    expect(() =>
      normalizeClientWebhookUrl("https://[::ffff:127.0.0.1]/events"),
    ).toThrow("non-public IP");
    expect(() =>
      normalizeClientWebhookUrl("https://[::ffff:7f00:1]/events"),
    ).toThrow("non-public IP");
  });
});
