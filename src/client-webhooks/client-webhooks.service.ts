import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  auditLogData,
  changedFields,
  mutationActor,
} from "../audit/audit-write.util.js";
import type { AuditRequestContext } from "../audit/audit.types.js";
import type { ApiPrincipal } from "../auth/auth.types.js";
import { Prisma } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma/prisma.service.js";
import {
  ClientWebhookSecretConfigError,
  ClientWebhookSecretService,
} from "./client-webhook-secret.service.js";
import {
  ClientWebhookUrlError,
  normalizeClientWebhookUrl,
  webhookUrlAuditMetadata,
} from "./client-webhook-url.util.js";
import type { CreateClientWebhookDto } from "./dto/create-client-webhook.dto.js";
import type { UpdateClientWebhookDto } from "./dto/update-client-webhook.dto.js";

interface ClientWebhookEndpointHealthRow {
  id: string;
  active: boolean;
  deliveriesTotal: number;
  pending: number;
  due: number;
  leased: number;
  delivered: number;
  failed: number;
  failed24h: number;
  lastDeliveredAt: Date | null;
  lastFailedAt: Date | null;
}

export type ClientWebhookEndpointHealthStatus =
  | "INACTIVE"
  | "NO_EVIDENCE"
  | "HEALTHY"
  | "DEGRADED";

@Injectable()
export class ClientWebhooksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: ClientWebhookSecretService,
    private readonly config: ConfigService,
  ) {}

  async create(
    principal: ApiPrincipal,
    dto: CreateClientWebhookDto,
    context?: AuditRequestContext,
  ) {
    const actor = mutationActor(principal);
    const name = this.normalizeName(dto.name);
    const url = this.normalizeUrl(dto.url);
    const events = [...dto.events].sort();
    const maxActiveEndpoints = this.maxActiveEndpoints();
    const maxTotalEndpoints = this.maxTotalEndpoints();
    const signingSecret = this.secrets.generateSigningSecret();
    const encrypted = this.encryptSecret(signingSecret);

    try {
      const endpoint = await this.prisma.$transaction(async (transaction) => {
        await transaction.$queryRaw<Array<{ locked: number }>>(Prisma.sql`
          SELECT 1::integer AS "locked"
          FROM pg_advisory_xact_lock(
            hashtextextended(${`client-webhook-endpoints:${actor.tenantId}`}, 0)
          )
        `);

        const [totalEndpointCount, activeEndpointCount] = await Promise.all([
          transaction.clientWebhookEndpoint.count({
            where: { tenantId: actor.tenantId },
          }),
          transaction.clientWebhookEndpoint.count({
            where: { tenantId: actor.tenantId, active: true },
          }),
        ]);
        if (totalEndpointCount >= maxTotalEndpoints) {
          throw new ConflictException(
            `Client webhook total endpoint limit reached (${maxTotalEndpoints})`,
          );
        }
        if (activeEndpointCount >= maxActiveEndpoints) {
          throw new ConflictException(
            `Client webhook active endpoint limit reached (${maxActiveEndpoints})`,
          );
        }

        const created = await transaction.clientWebhookEndpoint.create({
          data: {
            tenantId: actor.tenantId,
            name,
            url,
            events,
            ...encrypted,
          },
        });

        const audit = auditLogData(
          actor,
          context,
          "client_webhook.created",
          "ClientWebhookEndpoint",
          created.id,
          {
            name: created.name,
            active: created.active,
            events: created.events,
            ...webhookUrlAuditMetadata(created.url),
          },
        );
        if (audit) {
          await transaction.auditLog.create({ data: audit });
        }

        return created;
      });

      return {
        ...this.safeEndpoint(endpoint),
        signingSecret,
      };
    } catch (error) {
      this.rethrowUniqueConflict(error);
      throw error;
    }
  }

  list(tenantId: string) {
    return this.prisma.clientWebhookEndpoint.findMany({
      where: { tenantId },
      orderBy: [{ active: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
      select: this.safeSelect(),
    });
  }

  async findById(tenantId: string, id: string) {
    const endpoint = await this.prisma.clientWebhookEndpoint.findFirst({
      where: { id, tenantId },
      select: this.safeSelect(),
    });
    if (!endpoint) {
      throw new NotFoundException("Client webhook endpoint not found");
    }

    return endpoint;
  }

  async healthEvidence(tenantId: string, id: string) {
    const rows =
      await this.prisma.$queryRaw<ClientWebhookEndpointHealthRow[]>(Prisma.sql`
        SELECT
          e."id",
          e."active",
          COUNT(d."id")::int AS "deliveriesTotal",
          COUNT(d."id") FILTER (
            WHERE d."deliveredAt" IS NULL
              AND d."failedAt" IS NULL
          )::int AS "pending",
          COUNT(d."id") FILTER (
            WHERE d."deliveredAt" IS NULL
              AND d."failedAt" IS NULL
              AND d."nextAttemptAt" <= NOW()
              AND (
                d."processingLeaseUntil" IS NULL
                OR d."processingLeaseUntil" <= NOW()
              )
          )::int AS "due",
          COUNT(d."id") FILTER (
            WHERE d."deliveredAt" IS NULL
              AND d."failedAt" IS NULL
              AND d."processingLeaseUntil" > NOW()
          )::int AS "leased",
          COUNT(d."id") FILTER (
            WHERE d."deliveredAt" IS NOT NULL
          )::int AS "delivered",
          COUNT(d."id") FILTER (
            WHERE d."failedAt" IS NOT NULL
          )::int AS "failed",
          (
            SELECT COUNT(*)::int
            FROM (
              SELECT a."id"
              FROM "ClientWebhookDeliveryAttempt" AS a
              WHERE a."endpointId" = e."id"
                AND a."tenantId" = e."tenantId"
                AND a."outcome" = 'FAILED_TERMINAL'::"ClientWebhookDeliveryAttemptOutcome"
                AND a."completedAt" >= NOW() - INTERVAL '24 hours'
              UNION ALL
              SELECT legacy."id"
              FROM "ClientWebhookDelivery" AS legacy
              WHERE legacy."endpointId" = e."id"
                AND legacy."tenantId" = e."tenantId"
                AND legacy."failedAt" >= NOW() - INTERVAL '24 hours'
                AND NOT EXISTS (
                  SELECT 1
                  FROM "ClientWebhookDeliveryAttempt" AS existing
                  WHERE existing."deliveryId" = legacy."id"
                    AND existing."outcome" = 'FAILED_TERMINAL'::"ClientWebhookDeliveryAttemptOutcome"
                )
            ) AS failure_evidence
          ) AS "failed24h",
          MAX(d."deliveredAt") AS "lastDeliveredAt",
          GREATEST(
            MAX(d."failedAt"),
            (
              SELECT MAX(a."completedAt")
              FROM "ClientWebhookDeliveryAttempt" AS a
              WHERE a."endpointId" = e."id"
                AND a."tenantId" = e."tenantId"
                AND a."outcome" = 'FAILED_TERMINAL'::"ClientWebhookDeliveryAttemptOutcome"
            )
          ) AS "lastFailedAt"
        FROM "ClientWebhookEndpoint" AS e
        LEFT JOIN "ClientWebhookDelivery" AS d
          ON d."endpointId" = e."id"
          AND d."tenantId" = e."tenantId"
        WHERE e."id" = ${id}::uuid
          AND e."tenantId" = ${tenantId}::uuid
        GROUP BY e."id", e."active"
      `);

    const row = rows[0];
    if (!row) {
      throw new NotFoundException("Client webhook endpoint not found");
    }

    const status = this.endpointHealthStatus(row);
    return {
      endpointId: row.id,
      active: row.active,
      status,
      deliveriesTotal: row.deliveriesTotal,
      pending: row.pending,
      due: row.due,
      leased: row.leased,
      delivered: row.delivered,
      failed: row.failed,
      failed24h: row.failed24h,
      lastDeliveredAt: row.lastDeliveredAt?.toISOString() ?? null,
      lastFailedAt: row.lastFailedAt?.toISOString() ?? null,
      generatedAt: new Date().toISOString(),
    };
  }

  async update(
    principal: ApiPrincipal,
    id: string,
    dto: UpdateClientWebhookDto,
    context?: AuditRequestContext,
  ) {
    if (Object.values(dto).every((value) => value === undefined)) {
      throw new BadRequestException(
        "At least one client webhook field must be provided",
      );
    }

    const actor = mutationActor(principal);
    const name =
      dto.name === undefined ? undefined : this.normalizeName(dto.name);
    const url =
      dto.url === undefined ? undefined : this.normalizeUrl(dto.url);
    const events =
      dto.events === undefined ? undefined : [...dto.events].sort();

    try {
      return await this.prisma.$transaction(async (transaction) => {
        const existing = await transaction.clientWebhookEndpoint.findFirst({
          where: { id, tenantId: actor.tenantId },
        });
        if (!existing) {
          throw new NotFoundException("Client webhook endpoint not found");
        }

        if (dto.active === true && !existing.active) {
          const maxActiveEndpoints = this.maxActiveEndpoints();
          await transaction.$queryRaw<Array<{ locked: number }>>(Prisma.sql`
            SELECT 1::integer AS "locked"
            FROM pg_advisory_xact_lock(
              hashtextextended(${`client-webhook-endpoints:${actor.tenantId}`}, 0)
            )
          `);
          const activeEndpointCount =
            await transaction.clientWebhookEndpoint.count({
              where: {
                tenantId: actor.tenantId,
                active: true,
                id: { not: id },
              },
            });
          if (activeEndpointCount >= maxActiveEndpoints) {
            throw new ConflictException(
              `Client webhook active endpoint limit reached (${maxActiveEndpoints})`,
            );
          }
        }

        const updated = await transaction.clientWebhookEndpoint.update({
          where: { id },
          data: {
            name,
            url,
            events,
            active: dto.active,
          },
        });

        const audit = auditLogData(
          actor,
          context,
          "client_webhook.updated",
          "ClientWebhookEndpoint",
          id,
          {
            changedFields: changedFields(dto as Record<string, unknown>),
            active: updated.active,
            events: updated.events,
            ...(url ? webhookUrlAuditMetadata(url) : {}),
          },
        );
        if (audit) {
          await transaction.auditLog.create({ data: audit });
        }

        return this.safeEndpoint(updated);
      });
    } catch (error) {
      this.rethrowUniqueConflict(error);
      throw error;
    }
  }

  async rotateSecret(
    principal: ApiPrincipal,
    id: string,
    context?: AuditRequestContext,
  ) {
    const actor = mutationActor(principal);
    const signingSecret = this.secrets.generateSigningSecret();
    const encrypted = this.encryptSecret(signingSecret);

    const endpoint = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw<Array<{ locked: number }>>(Prisma.sql`
        SELECT 1::integer AS "locked"
        FROM pg_advisory_xact_lock(
          hashtextextended(${`client-webhook-secret:${id}`}, 0)
        )
      `);

      const existing = await transaction.clientWebhookEndpoint.findFirst({
        where: { id, tenantId: actor.tenantId },
      });
      if (!existing) {
        throw new NotFoundException("Client webhook endpoint not found");
      }

      const rotatedAt = new Date();
      await transaction.clientWebhookSigningSecret.create({
        data: {
          tenantId: actor.tenantId,
          endpointId: id,
          version: existing.secretVersion,
          secretCiphertext: existing.secretCiphertext,
          secretIv: existing.secretIv,
          secretTag: existing.secretTag,
          retiredAt: rotatedAt,
        },
      });

      const updated = await transaction.clientWebhookEndpoint.update({
        where: { id },
        data: {
          ...encrypted,
          secretVersion: { increment: 1 },
        },
      });

      const audit = auditLogData(
        actor,
        context,
        "client_webhook.secret_rotated",
        "ClientWebhookEndpoint",
        id,
        {
          active: updated.active,
          events: updated.events,
          previousSecretVersion: existing.secretVersion,
          currentSecretVersion: updated.secretVersion,
          ...webhookUrlAuditMetadata(updated.url),
        },
      );
      if (audit) {
        await transaction.auditLog.create({ data: audit });
      }

      return updated;
    });

    return {
      ...this.safeEndpoint(endpoint),
      signingSecret,
    };
  }

  private endpointHealthStatus(
    row: ClientWebhookEndpointHealthRow,
  ): ClientWebhookEndpointHealthStatus {
    if (!row.active) {
      return "INACTIVE";
    }
    const lastFailure = row.lastFailedAt?.getTime() ?? 0;
    const lastSuccess = row.lastDeliveredAt?.getTime() ?? 0;
    if (lastFailure === 0 && lastSuccess === 0) {
      return "NO_EVIDENCE";
    }

    if (lastFailure >= lastSuccess) {
      return "DEGRADED";
    }
    return "HEALTHY";
  }

  private safeSelect() {
    return {
      id: true,
      name: true,
      url: true,
      events: true,
      active: true,
      createdAt: true,
      updatedAt: true,
    } as const;
  }

  private safeEndpoint(endpoint: {
    id: string;
    name: string;
    url: string;
    events: string[];
    active: boolean;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: endpoint.id,
      name: endpoint.name,
      url: endpoint.url,
      events: endpoint.events,
      active: endpoint.active,
      createdAt: endpoint.createdAt,
      updatedAt: endpoint.updatedAt,
    };
  }

  private maxActiveEndpoints(): number {
    const raw = this.config.get(
      "CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT",
    );
    const value = Number(
      raw === undefined || raw === null || String(raw).trim() === ""
        ? 25
        : raw,
    );
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      throw new ServiceUnavailableException(
        "Client webhook active endpoint limit configuration is invalid",
      );
    }
    return value;
  }

  private maxTotalEndpoints(): number {
    const raw = this.config.get("CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT");
    const value = Number(
      raw === undefined || raw === null || String(raw).trim() === ""
        ? 100
        : raw,
    );
    if (!Number.isInteger(value) || value < 1 || value > 1000) {
      throw new ServiceUnavailableException(
        "Client webhook total endpoint limit configuration is invalid",
      );
    }

    const active = this.maxActiveEndpoints();
    if (active > value) {
      throw new ServiceUnavailableException(
        "Client webhook active endpoint limit cannot exceed total endpoint limit",
      );
    }
    return value;
  }

  private normalizeName(value: string): string {
    const name = value.trim();
    if (!name) {
      throw new BadRequestException(
        "Client webhook name must contain non-whitespace characters",
      );
    }
    return name;
  }

  private normalizeUrl(value: string): string {
    try {
      return normalizeClientWebhookUrl(value);
    } catch (error) {
      if (error instanceof ClientWebhookUrlError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private encryptSecret(secret: string) {
    try {
      return this.secrets.encrypt(secret);
    } catch (error) {
      if (error instanceof ClientWebhookSecretConfigError) {
        throw new ServiceUnavailableException(
          "Client webhook signing secrets are not configured",
        );
      }
      throw error;
    }
  }

  private rethrowUniqueConflict(error: unknown): void {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError
      && error.code === "P2002"
    ) {
      throw new ConflictException(
        "A client webhook endpoint with this name already exists for the tenant",
      );
    }
  }
}
