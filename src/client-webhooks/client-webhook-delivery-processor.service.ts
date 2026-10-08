import { createHash } from "node:crypto";
import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  type ClientWebhookDelivery,
  ClientWebhookDeliveryAttemptOutcome,
  Prisma,
} from "../generated/prisma/client.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { APP_USER_AGENT } from "../version.js";
import {
  ClientWebhookHttpError,
  ClientWebhookHttpService,
} from "./client-webhook-http.service.js";
import { ClientWebhookSecretService } from "./client-webhook-secret.service.js";
import { signClientWebhook } from "./client-webhook-signature.util.js";

@Injectable()
export class ClientWebhookDeliveryProcessorService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(
    ClientWebhookDeliveryProcessorService.name,
  );
  private timer?: NodeJS.Timeout;
  private processing = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: ClientWebhookSecretService,
    private readonly http: ClientWebhookHttpService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    const intervalMs = this.numberSetting(
      "CLIENT_WEBHOOK_PROCESSOR_INTERVAL_MS",
      500,
      250,
      60000,
    );

    this.timer = setInterval(() => {
      void this.processPendingOnce();
    }, intervalMs);
    this.timer.unref();

    void this.processPendingOnce();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async processPendingOnce(): Promise<number> {
    if (this.processing) {
      return 0;
    }

    this.processing = true;
    try {
      const batchSize = this.numberSetting(
        "CLIENT_WEBHOOK_PROCESSOR_BATCH_SIZE",
        50,
        1,
        500,
      );
      const deliveries = await this.claimDeliveries(batchSize);

      for (const delivery of deliveries) {
        await this.processDelivery(delivery);
      }

      return deliveries.length;
    } catch (error) {
      this.logger.error(
        "Client webhook delivery poll failed",
        error instanceof Error ? error.stack : String(error),
      );
      return 0;
    } finally {
      this.processing = false;
    }
  }

  private async processDelivery(
    delivery: ClientWebhookDelivery,
  ): Promise<void> {
    const maxAttempts = this.numberSetting(
      "CLIENT_WEBHOOK_MAX_ATTEMPTS",
      8,
      1,
      50,
    );

    const attemptStartedAt = new Date();
    let responseStatus: number | undefined;

    try {
      const endpoint = await this.prisma.clientWebhookEndpoint.findUnique({
        where: { id: delivery.endpointId },
        select: {
          id: true,
          tenantId: true,
          url: true,
          active: true,
          secretVersion: true,
          secretCiphertext: true,
          secretIv: true,
          secretTag: true,
        },
      });

      if (
        !endpoint
        || endpoint.tenantId !== delivery.tenantId
        || !endpoint.active
      ) {
        await this.failTerminal(
          delivery,
          attemptStartedAt,
          "Client webhook endpoint is missing, inactive, or tenant-mismatched",
        );
        return;
      }

      const body = JSON.stringify(delivery.payload);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const encryptedSecret = await this.resolveSigningSecret(
        delivery,
        endpoint,
      );
      if (!encryptedSecret) {
        await this.failTerminal(
          delivery,
          attemptStartedAt,
          "Client webhook signing-secret generation is unavailable",
        );
        return;
      }
      const secret = this.secrets.decrypt(encryptedSecret);
      const signature = signClientWebhook(secret, timestamp, body);

      responseStatus = await this.http.post(endpoint.url, body, {
        "Content-Type": "application/json",
        "User-Agent": APP_USER_AGENT,
        "X-ApiWhatsApp-Webhook-Id": delivery.id,
        "X-ApiWhatsApp-Webhook-Event": delivery.eventType,
        "X-ApiWhatsApp-Webhook-Timestamp": timestamp,
        "X-ApiWhatsApp-Webhook-Signature": signature,
      });

      if (responseStatus >= 200 && responseStatus < 300) {
        await this.persistOutcome(
          delivery,
          attemptStartedAt,
          ClientWebhookDeliveryAttemptOutcome.SUCCESS,
          {
            deliveredAt: new Date(),
            processingLeaseUntil: null,
            responseStatus,
            lastError: null,
          },
          undefined,
          responseStatus,
        );
        return;
      }

      const retryable =
        responseStatus === 408
        || responseStatus === 425
        || responseStatus === 429
        || responseStatus >= 500;

      const message = `Client webhook returned HTTP ${responseStatus}`;
      if (!retryable || delivery.attemptCount >= maxAttempts) {
        await this.failTerminal(
          delivery,
          attemptStartedAt,
          message,
          responseStatus,
        );
        return;
      }

      await this.scheduleRetry(
        delivery,
        attemptStartedAt,
        message,
        responseStatus,
      );
    } catch (error) {
      const retryable =
        !(error instanceof ClientWebhookHttpError) || error.retryable;
      const message = error instanceof Error ? error.message : String(error);

      if (!retryable || delivery.attemptCount >= maxAttempts) {
        await this.failTerminal(
          delivery,
          attemptStartedAt,
          message,
          responseStatus,
        );
        return;
      }

      await this.scheduleRetry(
        delivery,
        attemptStartedAt,
        message,
        responseStatus,
      );
    }
  }

  private async scheduleRetry(
    delivery: ClientWebhookDelivery,
    attemptStartedAt: Date,
    message: string,
    responseStatus?: number,
  ): Promise<void> {
    const delayMs = this.retryDelayMs(delivery.id, delivery.attemptCount);

    const persisted = await this.persistOutcome(
      delivery,
      attemptStartedAt,
      ClientWebhookDeliveryAttemptOutcome.RETRY_SCHEDULED,
      {
        nextAttemptAt: new Date(Date.now() + delayMs),
        processingLeaseUntil: null,
        responseStatus,
        lastError: message.slice(0, 2000),
      },
      message,
      responseStatus,
    );
    if (!persisted) {
      return;
    }

    this.logger.warn(
      `Client webhook delivery ${delivery.id} attempt=${delivery.attemptCount} scheduled retry in ${delayMs}ms`,
    );
  }

  private async failTerminal(
    delivery: ClientWebhookDelivery,
    attemptStartedAt: Date,
    message: string,
    responseStatus?: number,
  ): Promise<void> {
    const persisted = await this.persistOutcome(
      delivery,
      attemptStartedAt,
      ClientWebhookDeliveryAttemptOutcome.FAILED_TERMINAL,
      {
        failedAt: new Date(),
        processingLeaseUntil: null,
        responseStatus,
        lastError: message.slice(0, 2000),
      },
      message,
      responseStatus,
    );
    if (!persisted) {
      return;
    }

    this.logger.warn(
      `Client webhook delivery ${delivery.id} failed terminally after attempt=${delivery.attemptCount}`,
    );
  }

  private async persistOutcome(
    delivery: ClientWebhookDelivery,
    attemptStartedAt: Date,
    outcome: ClientWebhookDeliveryAttemptOutcome,
    deliveryData: Prisma.ClientWebhookDeliveryUpdateManyMutationInput,
    errorSummary?: string,
    responseStatus?: number,
  ): Promise<boolean> {
    const completedAt = new Date();
    const durationMs = Math.max(
      0,
      completedAt.getTime() - attemptStartedAt.getTime(),
    );

    if (!delivery.processingLeaseUntil) {
      this.logger.warn(
        `Client webhook delivery ${delivery.id} has no active lease; ignoring stale outcome`,
      );
      return false;
    }

    const persisted = await this.prisma.$transaction(async (transaction) => {
      const updated = await transaction.clientWebhookDelivery.updateMany({
        where: {
          id: delivery.id,
          deliveredAt: null,
          failedAt: null,
          attemptCount: delivery.attemptCount,
          redriveCount: delivery.redriveCount,
          processingLeaseUntil: delivery.processingLeaseUntil,
        },
        data: deliveryData,
      });

      if (updated.count !== 1) {
        const current = await transaction.$queryRaw<Array<{ id: string }>>(
          Prisma.sql`
            SELECT "id"
            FROM "ClientWebhookDelivery"
            WHERE "id" = ${delivery.id}::uuid
            FOR KEY SHARE
          `,
        );
        if (current.length === 0) {
          return false;
        }

        await transaction.clientWebhookDeliveryAttempt.createMany({
          data: [{
            tenantId: delivery.tenantId,
            endpointId: delivery.endpointId,
            deliveryId: delivery.id,
            redriveSequence: delivery.redriveCount,
            attemptNumber: delivery.attemptCount,
            outcome: ClientWebhookDeliveryAttemptOutcome.SUPERSEDED,
            startedAt: attemptStartedAt,
            completedAt,
            durationMs,
            responseStatus,
            errorSummary:
              "Lease ownership changed before outcome persistence",
          }],
          skipDuplicates: true,
        });
        return false;
      }

      await transaction.clientWebhookDeliveryAttempt.create({
        data: {
          tenantId: delivery.tenantId,
          endpointId: delivery.endpointId,
          deliveryId: delivery.id,
          redriveSequence: delivery.redriveCount,
          attemptNumber: delivery.attemptCount,
          outcome,
          startedAt: attemptStartedAt,
          completedAt,
          durationMs,
          responseStatus,
          errorSummary: errorSummary
            ? errorSummary.slice(0, 1000)
            : null,
        },
      });
      return true;
    });

    if (!persisted) {
      this.logger.warn(
        `Client webhook delivery ${delivery.id} attempt=${delivery.attemptCount} redrive=${delivery.redriveCount} was superseded before persistence`,
      );
    }
    return persisted;
  }

  private async resolveSigningSecret(
    delivery: ClientWebhookDelivery,
    endpoint: {
      id: string;
      tenantId: string;
      secretVersion: number;
      secretCiphertext: string;
      secretIv: string;
      secretTag: string;
    },
  ): Promise<{
    secretCiphertext: string;
    secretIv: string;
    secretTag: string;
  } | undefined> {
    if (delivery.signingSecretVersion === endpoint.secretVersion) {
      return {
        secretCiphertext: endpoint.secretCiphertext,
        secretIv: endpoint.secretIv,
        secretTag: endpoint.secretTag,
      };
    }

    const retired =
      await this.prisma.clientWebhookSigningSecret.findUnique({
        where: {
          endpointId_version: {
            endpointId: endpoint.id,
            version: delivery.signingSecretVersion,
          },
        },
        select: {
          tenantId: true,
          secretCiphertext: true,
          secretIv: true,
          secretTag: true,
        },
      });

    if (!retired || retired.tenantId !== delivery.tenantId) {
      return undefined;
    }

    return {
      secretCiphertext: retired.secretCiphertext,
      secretIv: retired.secretIv,
      secretTag: retired.secretTag,
    };
  }

  private async claimDeliveries(
    batchSize: number,
  ): Promise<ClientWebhookDelivery[]> {
    const leaseMs = this.numberSetting(
      "CLIENT_WEBHOOK_PROCESSOR_LEASE_MS",
      30000,
      5000,
      600000,
    );
    const httpTimeoutMs = this.numberSetting(
      "CLIENT_WEBHOOK_HTTP_TIMEOUT_MS",
      10000,
      500,
      60000,
    );
    if (leaseMs <= httpTimeoutMs) {
      throw new Error(
        "CLIENT_WEBHOOK_PROCESSOR_LEASE_MS must be greater than CLIENT_WEBHOOK_HTTP_TIMEOUT_MS",
      );
    }

    const leaseUntil = new Date(Date.now() + leaseMs);

    return this.prisma.$queryRaw<ClientWebhookDelivery[]>(Prisma.sql`
      WITH candidates AS (
        SELECT "id"
        FROM "ClientWebhookDelivery"
        WHERE "deliveredAt" IS NULL
          AND "failedAt" IS NULL
          AND "nextAttemptAt" <= NOW()
          AND (
            "processingLeaseUntil" IS NULL
            OR "processingLeaseUntil" <= NOW()
          )
        ORDER BY "createdAt" ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "ClientWebhookDelivery" AS d
      SET "processingLeaseUntil" = ${leaseUntil},
          "attemptCount" = d."attemptCount" + 1,
          "updatedAt" = NOW()
      FROM candidates
      WHERE d."id" = candidates."id"
      RETURNING d.*
    `);
  }

  private retryDelayMs(deliveryId: string, attemptCount: number): number {
    const exponent = Math.min(Math.max(attemptCount - 1, 0), 10);
    const exponential = Math.min(60 * 60 * 1000, 5000 * 2 ** exponent);
    const digest = createHash("sha256")
      .update(`${deliveryId}:${attemptCount}`)
      .digest();
    const jitter = digest.readUInt16BE(0) % 1001;

    return exponential + jitter;
  }

  private numberSetting(
    name: string,
    fallback: number,
    minimum: number,
    maximum: number,
  ): number {
    const configured = this.config.get<string | number>(name);
    const value = Number(configured ?? fallback);

    if (
      !Number.isFinite(value)
      || !Number.isInteger(value)
      || value < minimum
      || value > maximum
    ) {
      throw new Error(
        `${name} must be an integer between ${minimum} and ${maximum}`,
      );
    }

    return value;
  }
}
