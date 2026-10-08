import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import {
  auditLogData,
  mutationActor,
} from "../audit/audit-write.util.js";
import type { AuditRequestContext } from "../audit/audit.types.js";
import type { ApiPrincipal } from "../auth/auth.types.js";
import {
  ClientWebhookDeliveryAttemptOutcome,
  Prisma,
} from "../generated/prisma/client.js";
import { PrismaService } from "../prisma/prisma.service.js";
import {
  ClientWebhookDeliveryState,
  type ListClientWebhookDeliveriesQueryDto,
} from "./dto/client-webhook-delivery-query.dto.js";
import type { ListClientWebhookAttemptsQueryDto } from "./dto/list-client-webhook-attempts-query.dto.js";

const deliverySelect = {
  id: true,
  endpointId: true,
  eventType: true,
  sourceEventKey: true,
  attemptCount: true,
  redriveCount: true,
  nextAttemptAt: true,
  processingLeaseUntil: true,
  deliveredAt: true,
  failedAt: true,
  responseStatus: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ClientWebhookDeliverySelect;

type DeliveryRow = Prisma.ClientWebhookDeliveryGetPayload<{
  select: typeof deliverySelect;
}>;

@Injectable()
export class ClientWebhookDeliveriesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    tenantId: string,
    query: ListClientWebhookDeliveriesQueryDto,
  ) {
    if (
      !Number.isInteger(query.limit)
      || query.limit < 1
      || query.limit > 100
    ) {
      throw new BadRequestException(
        "Invalid client webhook delivery page parameters",
      );
    }

    const now = new Date();
    let position: Prisma.ClientWebhookDeliveryWhereInput = {};

    if (query.cursor) {
      const anchor = await this.prisma.clientWebhookDelivery.findFirst({
        where: { id: query.cursor, tenantId },
        select: { id: true, createdAt: true },
      });
      if (!anchor) {
        throw new BadRequestException(
          "Client webhook delivery cursor is invalid for this tenant",
        );
      }

      position = {
        OR: [
          { createdAt: { lt: anchor.createdAt } },
          { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ],
      };
    }

    const status = this.statusWhere(query.status, now);

    const rows = await this.prisma.clientWebhookDelivery.findMany({
      where: {
        tenantId,
        ...(query.endpointId ? { endpointId: query.endpointId } : {}),
        ...(query.eventType ? { eventType: query.eventType } : {}),
        AND: [position, status],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: query.limit + 1,
      select: deliverySelect,
    });

    const hasMore = rows.length > query.limit;
    const page = hasMore ? rows.slice(0, query.limit) : rows;

    return {
      items: page.map((row) => this.safeDelivery(row, now)),
      nextCursor: hasMore ? page.at(-1)?.id ?? null : null,
    };
  }

  async listAttempts(
    tenantId: string,
    deliveryId: string,
    query: ListClientWebhookAttemptsQueryDto,
  ) {
    if (
      !Number.isInteger(query.limit)
      || query.limit < 1
      || query.limit > 100
    ) {
      throw new BadRequestException(
        "Invalid client webhook attempt page parameters",
      );
    }

    const delivery = await this.prisma.clientWebhookDelivery.findFirst({
      where: { id: deliveryId, tenantId },
      select: { id: true },
    });
    if (!delivery) {
      throw new NotFoundException("Client webhook delivery not found");
    }

    let position: Prisma.ClientWebhookDeliveryAttemptWhereInput = {};
    if (query.cursor) {
      const anchor =
        await this.prisma.clientWebhookDeliveryAttempt.findFirst({
          where: {
            id: query.cursor,
            tenantId,
            deliveryId,
          },
          select: {
            id: true,
            redriveSequence: true,
            attemptNumber: true,
          },
        });
      if (!anchor) {
        throw new BadRequestException(
          "Client webhook attempt cursor is invalid for this delivery",
        );
      }

      position = {
        OR: [
          { redriveSequence: { lt: anchor.redriveSequence } },
          {
            redriveSequence: anchor.redriveSequence,
            attemptNumber: { lt: anchor.attemptNumber },
          },
        ],
      };
    }

    const rows = await this.prisma.clientWebhookDeliveryAttempt.findMany({
      where: {
        tenantId,
        deliveryId,
        AND: [position],
      },
      orderBy: [
        { redriveSequence: "desc" },
        { attemptNumber: "desc" },
        { createdAt: "desc" },
        { id: "desc" },
      ],
      take: query.limit + 1,
      select: {
        id: true,
        redriveSequence: true,
        attemptNumber: true,
        outcome: true,
        startedAt: true,
        completedAt: true,
        durationMs: true,
        responseStatus: true,
        errorSummary: true,
        createdAt: true,
      },
    });

    const hasMore = rows.length > query.limit;
    const items = hasMore ? rows.slice(0, query.limit) : rows;
    return {
      items,
      nextCursor: hasMore ? items.at(-1)?.id ?? null : null,
    };
  }

  async redrive(
    principal: ApiPrincipal,
    id: string,
    context?: AuditRequestContext,
  ) {
    const actor = mutationActor(principal);

    return this.prisma.$transaction(async (transaction) => {
      const existing = await transaction.clientWebhookDelivery.findFirst({
        where: { id, tenantId: actor.tenantId },
        select: {
          id: true,
          endpointId: true,
          eventType: true,
          attemptCount: true,
          redriveCount: true,
          failedAt: true,
          responseStatus: true,
          lastError: true,
        },
      });

      if (!existing) {
        throw new NotFoundException(
          "Client webhook delivery not found",
        );
      }
      if (!existing.failedAt) {
        throw new ConflictException(
          "Only terminally failed client webhook deliveries can be redriven",
        );
      }

      await transaction.clientWebhookDeliveryAttempt.createMany({
        data: [{
          tenantId: actor.tenantId,
          endpointId: existing.endpointId,
          deliveryId: existing.id,
          redriveSequence: existing.redriveCount,
          attemptNumber: existing.attemptCount,
          outcome: ClientWebhookDeliveryAttemptOutcome.FAILED_TERMINAL,
          startedAt: existing.failedAt,
          completedAt: existing.failedAt,
          durationMs: 0,
          responseStatus: existing.responseStatus,
          errorSummary: existing.lastError
            ? existing.lastError.slice(0, 1000)
            : null,
        }],
        skipDuplicates: true,
      });

      const resetAt = new Date();
      const updated = await transaction.clientWebhookDelivery.updateMany({
        where: {
          id,
          tenantId: actor.tenantId,
          failedAt: { not: null },
        },
        data: {
          attemptCount: 0,
          redriveCount: { increment: 1 },
          nextAttemptAt: resetAt,
          processingLeaseUntil: null,
          deliveredAt: null,
          failedAt: null,
          responseStatus: null,
          lastError: null,
        },
      });

      if (updated.count !== 1) {
        throw new ConflictException(
          "Client webhook delivery state changed; reload before redrive",
        );
      }

      const redriven = await transaction.clientWebhookDelivery.findFirstOrThrow({
        where: { id, tenantId: actor.tenantId },
        select: deliverySelect,
      });

      const audit = auditLogData(
        actor,
        context,
        "client_webhook.delivery_redriven",
        "ClientWebhookDelivery",
        id,
        {
          endpointId: existing.endpointId,
          eventType: existing.eventType,
          previousAttemptCount: existing.attemptCount,
          previousRedriveCount: existing.redriveCount,
          previousResponseStatus: existing.responseStatus,
        },
      );
      if (audit) {
        await transaction.auditLog.create({ data: audit });
      }

      return this.safeDelivery(redriven, resetAt);
    });
  }

  private statusWhere(
    status: "all" | ClientWebhookDeliveryState,
    now: Date,
  ): Prisma.ClientWebhookDeliveryWhereInput {
    switch (status) {
      case ClientWebhookDeliveryState.DELIVERED:
        return { deliveredAt: { not: null } };
      case ClientWebhookDeliveryState.FAILED:
        return { failedAt: { not: null } };
      case ClientWebhookDeliveryState.PROCESSING:
        return {
          deliveredAt: null,
          failedAt: null,
          processingLeaseUntil: { gt: now },
        };
      case ClientWebhookDeliveryState.PENDING:
        return {
          deliveredAt: null,
          failedAt: null,
          OR: [
            { processingLeaseUntil: null },
            { processingLeaseUntil: { lte: now } },
          ],
        };
      default:
        return {};
    }
  }

  private safeDelivery(row: DeliveryRow, now: Date) {
    return {
      ...row,
      state: this.state(row, now),
    };
  }

  private state(row: DeliveryRow, now: Date): ClientWebhookDeliveryState {
    if (row.deliveredAt) {
      return ClientWebhookDeliveryState.DELIVERED;
    }
    if (row.failedAt) {
      return ClientWebhookDeliveryState.FAILED;
    }
    if (
      row.processingLeaseUntil
      && row.processingLeaseUntil.getTime() > now.getTime()
    ) {
      return ClientWebhookDeliveryState.PROCESSING;
    }
    return ClientWebhookDeliveryState.PENDING;
  }
}
