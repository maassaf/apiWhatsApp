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
      const existing = await transaction.clientWebhookEndpoint.findFirst({
        where: { id, tenantId: actor.tenantId },
      });
      if (!existing) {
        throw new NotFoundException("Client webhook endpoint not found");
      }

      const updated = await transaction.clientWebhookEndpoint.update({
        where: { id },
        data: encrypted,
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
