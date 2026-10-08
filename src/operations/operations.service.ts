import { Injectable } from "@nestjs/common";
import {
  CampaignRecipientStatus,
  CampaignStatus,
  MessageDirection,
  MessageStatus,
  MessageTrafficClass,
  Prisma,
} from "../generated/prisma/client.js";
import { PrismaService } from "../prisma/prisma.service.js";

interface OutboxBacklogRow {
  pending: number;
  due: number;
  leased: number;
  withErrors: number;
  oldestPendingAgeSeconds: number | null;
}

interface MediaAssetOperationsRow {
  total: number;
  providerUploaded: number;
  failed: number;
  expired: number;
  retainedBinaries: number;
  retainedBytes: number;
  expiringWithin24Hours: number;
}

interface ClientWebhookOperationsRow {
  endpointsTotal: number;
  activeEndpoints: number;
  deliveriesTotal: number;
  pending: number;
  due: number;
  leased: number;
  delivered: number;
  failed: number;
  withErrors: number;
  oldestPendingAgeSeconds: number | null;
  lastDeliveredAt: Date | null;
  lastFailedAt: Date | null;
  endpointsWithFailures24h: number;
}

interface InboxResponseSlaOperationsRow {
  waitingForResponse: number;
  overdueUnescalated: number;
  escalatedUnresolved: number;
  oldestOverdueAgeSeconds: number | null;
}

export interface OperationsSnapshot {
  messages: {
    total: number;
    byStatus: Record<MessageStatus, number>;
    outboundByTrafficClass: Record<MessageTrafficClass, number>;
  };
  campaigns: {
    total: number;
    byStatus: Record<CampaignStatus, number>;
    recipientsByStatus: Record<CampaignRecipientStatus, number>;
  };
  outbox: {
    pending: number;
    due: number;
    leased: number;
    withErrors: number;
    oldestPendingAgeSeconds: number | null;
  };
  mediaAssets: {
    total: number;
    providerUploaded: number;
    failed: number;
    expired: number;
    retainedBinaries: number;
    retainedBytes: number;
    expiringWithin24Hours: number;
  };
  clientWebhooks: {
    endpointsTotal: number;
    activeEndpoints: number;
    deliveriesTotal: number;
    pending: number;
    due: number;
    leased: number;
    delivered: number;
    failed: number;
    withErrors: number;
    oldestPendingAgeSeconds: number | null;
    lastDeliveredAt: string | null;
    lastFailedAt: string | null;
    endpointsWithFailures24h: number;
  };
  inboxResponseSla: {
    waitingForResponse: number;
    overdueUnescalated: number;
    escalatedUnresolved: number;
    oldestOverdueAgeSeconds: number | null;
  };
  generatedAt: string;
}

@Injectable()
export class OperationsService {
  constructor(private readonly prisma: PrismaService) {}

  async snapshot(tenantId: string): Promise<OperationsSnapshot> {
    const [
      messageRows,
      trafficRows,
      campaignRows,
      recipientRows,
      outboxRows,
      mediaAssetRows,
      clientWebhookRows,
      inboxResponseSlaRows,
    ] = await Promise.all([
      this.prisma.message.groupBy({
        by: ["status"],
        where: { tenantId },
        _count: { _all: true },
      }),
      this.prisma.message.groupBy({
        by: ["trafficClass"],
        where: { tenantId, direction: MessageDirection.OUTBOUND },
        _count: { _all: true },
      }),
      this.prisma.campaign.groupBy({
        by: ["status"],
        where: { tenantId },
        _count: { _all: true },
      }),
      this.prisma.campaignRecipient.groupBy({
        by: ["status"],
        where: { campaign: { tenantId } },
        _count: { _all: true },
      }),
      this.prisma.$queryRaw<OutboxBacklogRow[]>(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE o."publishedAt" IS NULL)::int AS "pending",
          COUNT(*) FILTER (
            WHERE o."publishedAt" IS NULL
              AND o."nextAttemptAt" <= NOW()
              AND (o."processingLeaseUntil" IS NULL OR o."processingLeaseUntil" <= NOW())
          )::int AS "due",
          COUNT(*) FILTER (
            WHERE o."publishedAt" IS NULL
              AND o."processingLeaseUntil" > NOW()
          )::int AS "leased",
          COUNT(*) FILTER (
            WHERE o."publishedAt" IS NULL
              AND o."lastError" IS NOT NULL
          )::int AS "withErrors",
          EXTRACT(EPOCH FROM (
            NOW() - MIN(o."createdAt") FILTER (WHERE o."publishedAt" IS NULL)
          ))::int AS "oldestPendingAgeSeconds"
        FROM "OutboxEvent" AS o
        INNER JOIN "Message" AS m
          ON m."id" = o."aggregateId"
        WHERE o."aggregateType" = 'Message'
          AND o."eventType" = 'message.outbound.requested'
          AND m."tenantId" = ${tenantId}::uuid
      `),
      this.prisma.$queryRaw<MediaAssetOperationsRow[]>(Prisma.sql`
        SELECT
          COUNT(*)::int AS "total",
          COUNT(*) FILTER (WHERE a."providerUploadedAt" IS NOT NULL)::int AS "providerUploaded",
          COUNT(*) FILTER (WHERE a."failedAt" IS NOT NULL)::int AS "failed",
          COUNT(*) FILTER (
            WHERE a."expiresAt" IS NOT NULL
              AND a."expiresAt" <= NOW()
          )::int AS "expired",
          COUNT(*) FILTER (
            WHERE a."storageMode" <> 'DISABLED'
              AND a."storageKey" IS NOT NULL
              AND a."storedAt" IS NOT NULL
          )::int AS "retainedBinaries",
          COALESCE(SUM(a."size") FILTER (
            WHERE a."storageMode" <> 'DISABLED'
              AND a."storageKey" IS NOT NULL
              AND a."storedAt" IS NOT NULL
          ), 0)::double precision AS "retainedBytes",
          COUNT(*) FILTER (
            WHERE a."expiresAt" > NOW()
              AND a."expiresAt" <= NOW() + INTERVAL '24 hours'
          )::int AS "expiringWithin24Hours"
        FROM "MediaAsset" AS a
        WHERE a."tenantId" = ${tenantId}::uuid
      `),
      this.prisma.$queryRaw<ClientWebhookOperationsRow[]>(Prisma.sql`
        SELECT
          (
            SELECT COUNT(*)::int
            FROM "ClientWebhookEndpoint" AS e
            WHERE e."tenantId" = ${tenantId}::uuid
          ) AS "endpointsTotal",
          (
            SELECT COUNT(*)::int
            FROM "ClientWebhookEndpoint" AS e
            WHERE e."tenantId" = ${tenantId}::uuid
              AND e."active" = TRUE
          ) AS "activeEndpoints",
          COUNT(*)::int AS "deliveriesTotal",
          COUNT(*) FILTER (
            WHERE d."deliveredAt" IS NULL
              AND d."failedAt" IS NULL
          )::int AS "pending",
          COUNT(*) FILTER (
            WHERE d."deliveredAt" IS NULL
              AND d."failedAt" IS NULL
              AND d."nextAttemptAt" <= NOW()
              AND (
                d."processingLeaseUntil" IS NULL
                OR d."processingLeaseUntil" <= NOW()
              )
          )::int AS "due",
          COUNT(*) FILTER (
            WHERE d."deliveredAt" IS NULL
              AND d."failedAt" IS NULL
              AND d."processingLeaseUntil" > NOW()
          )::int AS "leased",
          COUNT(*) FILTER (WHERE d."deliveredAt" IS NOT NULL)::int AS "delivered",
          COUNT(*) FILTER (WHERE d."failedAt" IS NOT NULL)::int AS "failed",
          COUNT(*) FILTER (WHERE d."lastError" IS NOT NULL)::int AS "withErrors",
          EXTRACT(EPOCH FROM (
            NOW() - MIN(d."createdAt") FILTER (
              WHERE d."deliveredAt" IS NULL
                AND d."failedAt" IS NULL
            )
          ))::int AS "oldestPendingAgeSeconds",
          MAX(d."deliveredAt") AS "lastDeliveredAt",
          GREATEST(
            MAX(d."failedAt"),
            (
              SELECT MAX(a."completedAt")
              FROM "ClientWebhookDeliveryAttempt" AS a
              WHERE a."tenantId" = ${tenantId}::uuid
                AND a."outcome" = 'FAILED_TERMINAL'::"ClientWebhookDeliveryAttemptOutcome"
            )
          ) AS "lastFailedAt",
          (
            SELECT COUNT(DISTINCT failure_evidence."endpointId")::int
            FROM (
              SELECT a."endpointId"
              FROM "ClientWebhookDeliveryAttempt" AS a
              WHERE a."tenantId" = ${tenantId}::uuid
                AND a."outcome" = 'FAILED_TERMINAL'::"ClientWebhookDeliveryAttemptOutcome"
                AND a."completedAt" >= NOW() - INTERVAL '24 hours'
              UNION
              SELECT legacy."endpointId"
              FROM "ClientWebhookDelivery" AS legacy
              WHERE legacy."tenantId" = ${tenantId}::uuid
                AND legacy."failedAt" >= NOW() - INTERVAL '24 hours'
                AND NOT EXISTS (
                  SELECT 1
                  FROM "ClientWebhookDeliveryAttempt" AS existing
                  WHERE existing."deliveryId" = legacy."id"
                    AND existing."outcome" = 'FAILED_TERMINAL'::"ClientWebhookDeliveryAttemptOutcome"
                )
            ) AS failure_evidence
          ) AS "endpointsWithFailures24h"
        FROM "ClientWebhookDelivery" AS d
        WHERE d."tenantId" = ${tenantId}::uuid
      `),
      this.prisma.$queryRaw<InboxResponseSlaOperationsRow[]>(Prisma.sql`
        SELECT
          COUNT(*) FILTER (
            WHERE c."status" IN ('OPEN'::"ConversationStatus", 'PENDING'::"ConversationStatus")
              AND c."responseSlaStartedAt" IS NOT NULL
              AND c."responseSlaDueAt" IS NOT NULL
              AND c."responseSlaRespondedAt" IS NULL
          )::int AS "waitingForResponse",
          COUNT(*) FILTER (
            WHERE c."status" IN ('OPEN'::"ConversationStatus", 'PENDING'::"ConversationStatus")
              AND c."responseSlaDueAt" <= NOW()
              AND c."responseSlaRespondedAt" IS NULL
              AND c."responseSlaEscalatedAt" IS NULL
          )::int AS "overdueUnescalated",
          COUNT(*) FILTER (
            WHERE c."status" IN ('OPEN'::"ConversationStatus", 'PENDING'::"ConversationStatus")
              AND c."responseSlaRespondedAt" IS NULL
              AND c."responseSlaEscalatedAt" IS NOT NULL
          )::int AS "escalatedUnresolved",
          EXTRACT(EPOCH FROM (
            NOW() - MIN(c."responseSlaDueAt") FILTER (
              WHERE c."status" IN ('OPEN'::"ConversationStatus", 'PENDING'::"ConversationStatus")
                AND c."responseSlaDueAt" <= NOW()
                AND c."responseSlaRespondedAt" IS NULL
            )
          ))::int AS "oldestOverdueAgeSeconds"
        FROM "Conversation" AS c
        WHERE c."tenantId" = ${tenantId}::uuid
      `),
    ]);

    const messagesByStatus = this.zeroedRecord(MessageStatus);
    for (const row of messageRows) {
      messagesByStatus[row.status] = row._count._all;
    }

    const outboundByTrafficClass = this.zeroedRecord(MessageTrafficClass);
    for (const row of trafficRows) {
      outboundByTrafficClass[row.trafficClass] = row._count._all;
    }

    const campaignsByStatus = this.zeroedRecord(CampaignStatus);
    for (const row of campaignRows) {
      campaignsByStatus[row.status] = row._count._all;
    }

    const recipientsByStatus = this.zeroedRecord(CampaignRecipientStatus);
    for (const row of recipientRows) {
      recipientsByStatus[row.status] = row._count._all;
    }

    const outbox = outboxRows[0] ?? {
      pending: 0,
      due: 0,
      leased: 0,
      withErrors: 0,
      oldestPendingAgeSeconds: null,
    };
    const mediaAssets = mediaAssetRows[0] ?? {
      total: 0,
      providerUploaded: 0,
      failed: 0,
      expired: 0,
      retainedBinaries: 0,
      retainedBytes: 0,
      expiringWithin24Hours: 0,
    };

    const clientWebhookRow = clientWebhookRows[0] ?? {
      endpointsTotal: 0,
      activeEndpoints: 0,
      deliveriesTotal: 0,
      pending: 0,
      due: 0,
      leased: 0,
      delivered: 0,
      failed: 0,
      withErrors: 0,
      oldestPendingAgeSeconds: null,
      lastDeliveredAt: null,
      lastFailedAt: null,
      endpointsWithFailures24h: 0,
    };
    const clientWebhooks = {
      ...clientWebhookRow,
      lastDeliveredAt:
        clientWebhookRow.lastDeliveredAt?.toISOString() ?? null,
      lastFailedAt:
        clientWebhookRow.lastFailedAt?.toISOString() ?? null,
    };

    const inboxResponseSla = inboxResponseSlaRows[0] ?? {
      waitingForResponse: 0,
      overdueUnescalated: 0,
      escalatedUnresolved: 0,
      oldestOverdueAgeSeconds: null,
    };

    return {
      messages: {
        total: this.total(messagesByStatus),
        byStatus: messagesByStatus,
        outboundByTrafficClass,
      },
      campaigns: {
        total: this.total(campaignsByStatus),
        byStatus: campaignsByStatus,
        recipientsByStatus,
      },
      outbox,
      mediaAssets,
      clientWebhooks,
      inboxResponseSla,
      generatedAt: new Date().toISOString(),
    };
  }

  private zeroedRecord<T extends string>(values: Record<string, T>): Record<T, number> {
    return Object.fromEntries(Object.values(values).map((value) => [value, 0])) as Record<T, number>;
  }

  private total<T extends string>(record: Record<T, number>): number {
    return Object.values<number>(record).reduce((sum, value) => sum + value, 0);
  }
}
