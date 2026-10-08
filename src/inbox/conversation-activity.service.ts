import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { ClientWebhookFanoutService } from "../client-webhooks/client-webhook-fanout.service.js";
import { ClientWebhookEventType } from "../client-webhooks/client-webhook.types.js";
import {
  ConversationStatus,
  MessageType,
  Prisma,
} from "../generated/prisma/client.js";

interface InboundActivity {
  tenantId: string;
  senderId: string;
  contactId: string;
  occurredAt: Date;
}

interface OutboundActivity {
  tenantId: string;
  senderId: string;
  phone: string;
  messageType: MessageType;
  occurredAt: Date;
}

@Injectable()
export class ConversationActivityService {
  constructor(
    @Optional()
    private readonly clientWebhookFanout?: ClientWebhookFanoutService,
  ) {}

  async recordInbound(
    transaction: Prisma.TransactionClient,
    activity: InboundActivity,
  ): Promise<string> {
    await this.lockLifecycle(
      transaction,
      activity.tenantId,
      activity.senderId,
      activity.contactId,
    );

    const existing = await transaction.conversation.findUnique({
      where: {
        tenantId_senderId_contactId: {
          tenantId: activity.tenantId,
          senderId: activity.senderId,
          contactId: activity.contactId,
        },
      },
      select: {
        status: true,
        lifecycleRevision: true,
      },
    });

    const startsResponseSlaCycle = Prisma.sql`
      EXCLUDED."lastInboundAt" > COALESCE("Conversation"."lastInboundAt", '-infinity'::timestamp)
      AND EXCLUDED."lastInboundAt" > COALESCE("Conversation"."lastOutboundAt", '-infinity'::timestamp)
      AND (
        "Conversation"."status" = 'RESOLVED'::"ConversationStatus"
        OR "Conversation"."responseSlaDueAt" IS NULL
        OR "Conversation"."responseSlaRespondedAt" IS NOT NULL
      )
    `;
    const responseSlaMinutes = Prisma.sql`
      (
        SELECT team."responseSlaMinutes"
        FROM "ConversationTeamAssignment" assignment
        JOIN "InboxTeam" team
          ON team."tenantId" = assignment."tenantId"
          AND team."id" = assignment."teamId"
        WHERE assignment."tenantId" = "Conversation"."tenantId"
          AND assignment."conversationId" = "Conversation"."id"
        LIMIT 1
      )
    `;

    const rows = await transaction.$queryRaw<
      Array<{ id: string; lifecycleRevision: number }>
    >(Prisma.sql`
      INSERT INTO "Conversation" (
        "id",
        "tenantId",
        "contactId",
        "senderId",
        "status",
        "lifecycleRevision",
        "priority",
        "unreadCount",
        "lastMessageAt",
        "lastInboundAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        ${randomUUID()}::uuid,
        ${activity.tenantId}::uuid,
        ${activity.contactId}::uuid,
        ${activity.senderId}::uuid,
        'OPEN'::"ConversationStatus",
        1,
        'NORMAL'::"ConversationPriority",
        1,
        ${activity.occurredAt},
        ${activity.occurredAt},
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT ("tenantId", "senderId", "contactId") DO UPDATE SET
        "status" = 'OPEN'::"ConversationStatus",
        "lifecycleRevision" = CASE
          WHEN "Conversation"."status" = 'RESOLVED'::"ConversationStatus"
            THEN "Conversation"."lifecycleRevision" + 1
          ELSE "Conversation"."lifecycleRevision"
        END,
        "resolvedAt" = NULL,
        "unreadCount" = "Conversation"."unreadCount" + 1,
        "lastMessageAt" = GREATEST("Conversation"."lastMessageAt", EXCLUDED."lastMessageAt"),
        "lastInboundAt" = GREATEST(
          COALESCE("Conversation"."lastInboundAt", EXCLUDED."lastInboundAt"),
          EXCLUDED."lastInboundAt"
        ),
        "responseSlaStartedAt" = CASE
          WHEN ${startsResponseSlaCycle} THEN
            CASE WHEN ${responseSlaMinutes} IS NULL THEN NULL ELSE EXCLUDED."lastInboundAt" END
          ELSE "Conversation"."responseSlaStartedAt"
        END,
        "responseSlaDueAt" = CASE
          WHEN ${startsResponseSlaCycle} THEN
            CASE
              WHEN ${responseSlaMinutes} IS NULL THEN NULL
              ELSE EXCLUDED."lastInboundAt" + (${responseSlaMinutes} * INTERVAL '1 minute')
            END
          ELSE "Conversation"."responseSlaDueAt"
        END,
        "responseSlaRespondedAt" = CASE
          WHEN ${startsResponseSlaCycle} THEN NULL
          ELSE "Conversation"."responseSlaRespondedAt"
        END,
        "responseSlaEscalatedAt" = CASE
          WHEN ${startsResponseSlaCycle} THEN NULL
          ELSE "Conversation"."responseSlaEscalatedAt"
        END,
        "updatedAt" = CURRENT_TIMESTAMP
      RETURNING "id", "lifecycleRevision"
    `);

    const conversation = rows[0];
    if (!conversation) {
      throw new Error("Unable to create or update inbound conversation");
    }

    if (!existing || existing.status === ConversationStatus.RESOLVED) {
      await this.enqueueOpened(transaction, {
        tenantId: activity.tenantId,
        senderId: activity.senderId,
        contactId: activity.contactId,
        conversationId: conversation.id,
        lifecycleRevision: conversation.lifecycleRevision,
        occurredAt: activity.occurredAt,
      });
    }

    return conversation.id;
  }

  async recordOutbound(
    transaction: Prisma.TransactionClient,
    activity: OutboundActivity,
  ): Promise<string | undefined> {
    // Templates, including marketing campaigns, must not create or reopen inbox conversations.
    if (activity.messageType === MessageType.TEMPLATE) {
      return undefined;
    }

    const contact = await transaction.contact.findUnique({
      where: {
        tenantId_phone: {
          tenantId: activity.tenantId,
          phone: activity.phone,
        },
      },
      select: { id: true },
    });
    if (!contact) {
      return undefined;
    }

    await this.lockLifecycle(
      transaction,
      activity.tenantId,
      activity.senderId,
      contact.id,
    );

    const existing = await transaction.conversation.findUnique({
      where: {
        tenantId_senderId_contactId: {
          tenantId: activity.tenantId,
          senderId: activity.senderId,
          contactId: contact.id,
        },
      },
      select: {
        status: true,
        lifecycleRevision: true,
      },
    });

    const closesResponseSlaCycle = Prisma.sql`
      "Conversation"."status" <> 'RESOLVED'::"ConversationStatus"
      AND "Conversation"."responseSlaStartedAt" IS NOT NULL
      AND "Conversation"."responseSlaDueAt" IS NOT NULL
      AND "Conversation"."responseSlaRespondedAt" IS NULL
      AND EXCLUDED."lastOutboundAt" >= "Conversation"."responseSlaStartedAt"
      AND EXCLUDED."lastOutboundAt" > COALESCE("Conversation"."lastOutboundAt", '-infinity'::timestamp)
    `;

    const rows = await transaction.$queryRaw<
      Array<{ id: string; lifecycleRevision: number }>
    >(Prisma.sql`
      INSERT INTO "Conversation" (
        "id",
        "tenantId",
        "contactId",
        "senderId",
        "status",
        "lifecycleRevision",
        "priority",
        "unreadCount",
        "lastMessageAt",
        "lastOutboundAt",
        "createdAt",
        "updatedAt"
      ) VALUES (
        ${randomUUID()}::uuid,
        ${activity.tenantId}::uuid,
        ${contact.id}::uuid,
        ${activity.senderId}::uuid,
        'OPEN'::"ConversationStatus",
        1,
        'NORMAL'::"ConversationPriority",
        0,
        ${activity.occurredAt},
        ${activity.occurredAt},
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      )
      ON CONFLICT ("tenantId", "senderId", "contactId") DO UPDATE SET
        "status" = 'OPEN'::"ConversationStatus",
        "lifecycleRevision" = CASE
          WHEN "Conversation"."status" = 'RESOLVED'::"ConversationStatus"
            THEN "Conversation"."lifecycleRevision" + 1
          ELSE "Conversation"."lifecycleRevision"
        END,
        "resolvedAt" = NULL,
        "lastMessageAt" = GREATEST("Conversation"."lastMessageAt", EXCLUDED."lastMessageAt"),
        "lastOutboundAt" = GREATEST(
          COALESCE("Conversation"."lastOutboundAt", EXCLUDED."lastOutboundAt"),
          EXCLUDED."lastOutboundAt"
        ),
        "responseSlaStartedAt" = CASE
          WHEN "Conversation"."status" = 'RESOLVED'::"ConversationStatus" THEN NULL
          ELSE "Conversation"."responseSlaStartedAt"
        END,
        "responseSlaDueAt" = CASE
          WHEN "Conversation"."status" = 'RESOLVED'::"ConversationStatus" THEN NULL
          ELSE "Conversation"."responseSlaDueAt"
        END,
        "responseSlaRespondedAt" = CASE
          WHEN "Conversation"."status" = 'RESOLVED'::"ConversationStatus" THEN NULL
          WHEN ${closesResponseSlaCycle} THEN EXCLUDED."lastOutboundAt"
          ELSE "Conversation"."responseSlaRespondedAt"
        END,
        "responseSlaEscalatedAt" = CASE
          WHEN "Conversation"."status" = 'RESOLVED'::"ConversationStatus" THEN NULL
          ELSE "Conversation"."responseSlaEscalatedAt"
        END,
        "updatedAt" = CURRENT_TIMESTAMP
      RETURNING "id", "lifecycleRevision"
    `);

    const conversation = rows[0];
    if (!conversation) {
      throw new Error("Unable to create or update outbound conversation");
    }

    if (!existing || existing.status === ConversationStatus.RESOLVED) {
      await this.enqueueOpened(transaction, {
        tenantId: activity.tenantId,
        senderId: activity.senderId,
        contactId: contact.id,
        conversationId: conversation.id,
        lifecycleRevision: conversation.lifecycleRevision,
        occurredAt: activity.occurredAt,
      });
    }

    return conversation.id;
  }

  private async lockLifecycle(
    transaction: Prisma.TransactionClient,
    tenantId: string,
    senderId: string,
    contactId: string,
  ): Promise<void> {
    const key = `${tenantId}\u001f${senderId}\u001f${contactId}`;
    await transaction.$queryRaw(
      Prisma.sql`SELECT 1::integer AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
    );
  }

  private async enqueueOpened(
    transaction: Prisma.TransactionClient,
    input: {
      tenantId: string;
      senderId: string;
      contactId: string;
      conversationId: string;
      lifecycleRevision: number;
      occurredAt: Date;
    },
  ): Promise<void> {
    await this.clientWebhookFanout?.enqueue(transaction, {
      tenantId: input.tenantId,
      eventType: ClientWebhookEventType.CONVERSATION_OPENED,
      sourceEventKey:
        `conversation:${input.conversationId}:opened:${input.lifecycleRevision}`,
      occurredAt: input.occurredAt,
      data: {
        conversationId: input.conversationId,
        senderId: input.senderId,
        contactId: input.contactId,
        status: ConversationStatus.OPEN,
        lifecycleRevision: input.lifecycleRevision,
      },
    });
  }
}
