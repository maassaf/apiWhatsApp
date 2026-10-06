import { jest } from "@jest/globals";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ClientWebhookHttpError,
  ClientWebhookHttpService,
} from "../src/client-webhooks/client-webhook-http.service.js";

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe("ClientWebhookHttpService", () => {
  const get = jest.fn();
  const service = new ClientWebhookHttpService({ get } as never);
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = "test";
    get.mockImplementation((name: string) =>
      name === "CLIENT_WEBHOOK_HTTP_TIMEOUT_MS" ? "2000" : undefined,
    );
  });

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("posts the exact body to a DNS-pinned local test endpoint", async () => {
    let receivedBody = "";
    let receivedHost = "";
    let receivedSignature = "";

    const server = createServer((request, response) => {
      receivedHost = request.headers.host ?? "";
      receivedSignature =
        String(request.headers["x-apiwhatsapp-signature"] ?? "");
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        receivedBody += chunk;
      });
      request.on("end", () => {
        response.statusCode = 204;
        response.end();
      });
    });

    const port = await listen(server);
    try {
      const status = await service.post(
        `http://127.0.0.1:${port}/events?source=test`,
        '{"id":"evt_1"}',
        {
          "Content-Type": "application/json",
          "X-ApiWhatsApp-Signature": "v1=abc",
        },
      );

      expect(status).toBe(204);
      expect(receivedBody).toBe('{"id":"evt_1"}');
      expect(receivedHost).toBe(`127.0.0.1:${port}`);
      expect(receivedSignature).toBe("v1=abc");
    } finally {
      await close(server);
    }
  });

  it("fails closed on literal private targets outside test mode", async () => {
    process.env.NODE_ENV = "production";

    await expect(
      service.post("https://127.0.0.1/events", "{}", {}),
    ).rejects.toEqual(
      expect.objectContaining<ClientWebhookHttpError>({
        retryable: false,
      }),
    );
  });

  it("fails closed on canonical IPv4-mapped loopback targets outside test mode", async () => {
    process.env.NODE_ENV = "production";

    await expect(
      service.post("https://[::ffff:127.0.0.1]/events", "{}", {}),
    ).rejects.toEqual(
      expect.objectContaining<ClientWebhookHttpError>({
        retryable: false,
      }),
    );
  });

  it("bounds DNS resolution with a retryable transport timeout", async () => {
    const internal = service as unknown as {
      withTimeout<T>(
        operation: Promise<T>,
        timeoutMs: number,
        message: string,
      ): Promise<T>;
    };

    await expect(
      internal.withTimeout(
        new Promise<string[]>(() => undefined),
        5,
        "Client webhook DNS resolution timed out",
      ),
    ).rejects.toEqual(
      expect.objectContaining<ClientWebhookHttpError>({
        message: "Client webhook DNS resolution timed out",
        retryable: true,
      }),
    );
  });

  it("passes only the remaining total timeout budget to the pinned request", async () => {
    process.env.NODE_ENV = "production";
    get.mockImplementation((name: string) =>
      name === "CLIENT_WEBHOOK_HTTP_TIMEOUT_MS" ? "500" : undefined,
    );

    const internal = service as unknown as {
      resolveAddresses(hostname: string): Promise<string[]>;
      requestPinned(
        url: URL,
        originalHostname: string,
        address: string,
        body: string,
        headers: Record<string, string>,
        timeoutMs: number,
      ): Promise<number>;
    };
    const resolveSpy = jest
      .spyOn(internal, "resolveAddresses")
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return ["8.8.8.8"];
      });
    const requestSpy = jest
      .spyOn(internal, "requestPinned")
      .mockResolvedValue(204);

    try {
      await expect(
        service.post("https://hooks.example.com/events", "{}", {}),
      ).resolves.toBe(204);

      const remaining = requestSpy.mock.calls[0]?.[5] as number;
      expect(remaining).toBeGreaterThan(0);
      expect(remaining).toBeLessThan(500);
    } finally {
      resolveSpy.mockRestore();
      requestSpy.mockRestore();
    }
  });

  it("enforces an absolute HTTP deadline even while the peer keeps the socket active", async () => {
    let keepAlive: NodeJS.Timeout | undefined;
    const server = createServer((_request, response) => {
      keepAlive = setInterval(() => {
        if (!response.destroyed) {
          response.writeContinue();
        }
      }, 5);
      keepAlive.unref();
      response.once("close", () => {
        if (keepAlive) {
          clearInterval(keepAlive);
        }
      });
    });

    const port = await listen(server);
    const internal = service as unknown as {
      requestPinned(
        url: URL,
        originalHostname: string,
        address: string,
        body: string,
        headers: Record<string, string>,
        timeoutMs: number,
      ): Promise<number>;
    };

    const startedAt = Date.now();
    try {
      await expect(
        internal.requestPinned(
          new URL(`http://127.0.0.1:${port}/events`),
          "127.0.0.1",
          "127.0.0.1",
          "{}",
          { "Content-Type": "application/json" },
          40,
        ),
      ).rejects.toEqual(
        expect.objectContaining<ClientWebhookHttpError>({
          message: "Client webhook request timed out",
          retryable: true,
        }),
      );

      expect(Date.now() - startedAt).toBeLessThan(250);
    } finally {
      if (keepAlive) {
        clearInterval(keepAlive);
      }
      await close(server);
    }
  });

  it("rejects an unsafe timeout configuration before opening a request", async () => {
    get.mockImplementation((name: string) =>
      name === "CLIENT_WEBHOOK_HTTP_TIMEOUT_MS" ? "100" : undefined,
    );

    await expect(
      service.post("http://127.0.0.1:65535/events", "{}", {}),
    ).rejects.toThrow("must be between 500 and 60000");
  });

  it("marks DNS resolution failures as retryable", async () => {
    await expect(
      service.post("http://does-not-exist.invalid/events", "{}", {}),
    ).rejects.toEqual(
      expect.objectContaining<ClientWebhookHttpError>({
        retryable: true,
      }),
    );
  });
});
