import { jest } from "@jest/globals";
import {
  ConversationStatus,
  MessageType,
} from "../src/generated/prisma/client.js";
import { ConversationActivityService } from "../src/inbox/conversation-activity.service.js";

describe("ConversationActivityService", () => {
  const fanoutEnqueue = jest.fn();
  const service = new ConversationActivityService({
    enqueue: fanoutEnqueue,
  } as never);

  beforeEach(() => {
    jest.clearAllMocks();
    fanoutEnqueue.mockResolvedValue(1);
  });

  it("emits one opened event for a newly created inbound conversation", async () => {
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ pg_advisory_xact_lock: null }])
      .mockResolvedValueOnce([
        { id: "conversation-1", lifecycleRevision: 1 },
      ]);
    const conversationFindUnique = jest.fn().mockResolvedValue(null);
    const transaction = {
      $queryRaw: queryRaw,
      conversation: { findUnique: conversationFindUnique },
    };

    const occurredAt = new Date("2026-09-10T08:00:00.000Z");
    const result = await service.recordInbound(
      transaction as never,
      {
        tenantId: "11111111-1111-4111-8111-111111111111",
        senderId: "22222222-2222-4222-8222-222222222222",
        contactId: "33333333-3333-4333-8333-333333333333",
        occurredAt,
      },
    );

    expect(result).toBe("conversation-1");
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(conversationFindUnique).toHaveBeenCalledWith({
      where: {
        tenantId_senderId_contactId: {
          tenantId: "11111111-1111-4111-8111-111111111111",
          senderId: "22222222-2222-4222-8222-222222222222",
          contactId: "33333333-3333-4333-8333-333333333333",
        },
      },
      select: {
        status: true,
        lifecycleRevision: true,
      },
    });
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      transaction,
      {
        tenantId: "11111111-1111-4111-8111-111111111111",
        eventType: "conversation.opened",
        sourceEventKey: "conversation:conversation-1:opened:1",
        occurredAt,
        data: {
          conversationId: "conversation-1",
          senderId: "22222222-2222-4222-8222-222222222222",
          contactId: "33333333-3333-4333-8333-333333333333",
          status: ConversationStatus.OPEN,
          lifecycleRevision: 1,
        },
      },
    );
  });

  it("does not emit another opened event for activity inside the same active lifecycle", async () => {
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ pg_advisory_xact_lock: null }])
      .mockResolvedValueOnce([
        { id: "conversation-1", lifecycleRevision: 4 },
      ]);
    const conversationFindUnique = jest.fn().mockResolvedValue({
      status: ConversationStatus.OPEN,
      lifecycleRevision: 4,
    });

    await service.recordInbound(
      {
        $queryRaw: queryRaw,
        conversation: { findUnique: conversationFindUnique },
      } as never,
      {
        tenantId: "11111111-1111-4111-8111-111111111111",
        senderId: "22222222-2222-4222-8222-222222222222",
        contactId: "33333333-3333-4333-8333-333333333333",
        occurredAt: new Date("2026-09-10T08:01:00.000Z"),
      },
    );

    expect(fanoutEnqueue).not.toHaveBeenCalled();
  });

  it("increments the lifecycle revision and emits opened when inbound activity reopens RESOLVED", async () => {
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ pg_advisory_xact_lock: null }])
      .mockResolvedValueOnce([
        { id: "conversation-1", lifecycleRevision: 5 },
      ]);
    const conversationFindUnique = jest.fn().mockResolvedValue({
      status: ConversationStatus.RESOLVED,
      lifecycleRevision: 4,
    });

    await service.recordInbound(
      {
        $queryRaw: queryRaw,
        conversation: { findUnique: conversationFindUnique },
      } as never,
      {
        tenantId: "11111111-1111-4111-8111-111111111111",
        senderId: "22222222-2222-4222-8222-222222222222",
        contactId: "33333333-3333-4333-8333-333333333333",
        occurredAt: new Date("2026-09-10T08:02:00.000Z"),
      },
    );

    const upsertSql = queryRaw.mock.calls[1]?.[0] as {
      strings?: readonly string[];
    };
    const text = upsertSql.strings?.join(" ") ?? "";
    expect(text).toContain('"lifecycleRevision"');
    expect(text).toContain(
      '"Conversation"."lifecycleRevision" + 1',
    );
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        eventType: "conversation.opened",
        sourceEventKey: "conversation:conversation-1:opened:5",
        data: expect.objectContaining({
          lifecycleRevision: 5,
        }),
      }),
    );
  });

  it("does not create or reopen inbox conversations for template traffic", async () => {
    const contactFindUnique = jest.fn();
    const queryRaw = jest.fn();

    const result = await service.recordOutbound(
      {
        contact: { findUnique: contactFindUnique },
        $queryRaw: queryRaw,
      } as never,
      {
        tenantId: "tenant-1",
        senderId: "sender-1",
        phone: "96170123456",
        messageType: MessageType.TEMPLATE,
        occurredAt: new Date(),
      },
    );

    expect(result).toBeUndefined();
    expect(contactFindUnique).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
    expect(fanoutEnqueue).not.toHaveBeenCalled();
  });

  it("links free-form outbound activity and emits opened only for a new lifecycle", async () => {
    const contactFindUnique = jest.fn().mockResolvedValue({
      id: "33333333-3333-4333-8333-333333333333",
    });
    const conversationFindUnique = jest.fn().mockResolvedValue(null);
    const queryRaw = jest
      .fn()
      .mockResolvedValueOnce([{ pg_advisory_xact_lock: null }])
      .mockResolvedValueOnce([
        { id: "conversation-1", lifecycleRevision: 1 },
      ]);
    const transaction = {
      contact: { findUnique: contactFindUnique },
      conversation: { findUnique: conversationFindUnique },
      $queryRaw: queryRaw,
    };

    const occurredAt = new Date("2026-09-10T08:30:00.000Z");
    const result = await service.recordOutbound(
      transaction as never,
      {
        tenantId: "11111111-1111-4111-8111-111111111111",
        senderId: "22222222-2222-4222-8222-222222222222",
        phone: "96170123456",
        messageType: MessageType.TEXT,
        occurredAt,
      },
    );

    expect(result).toBe("conversation-1");
    expect(contactFindUnique).toHaveBeenCalledWith({
      where: {
        tenantId_phone: {
          tenantId: "11111111-1111-4111-8111-111111111111",
          phone: "96170123456",
        },
      },
      select: { id: true },
    });
    expect(queryRaw).toHaveBeenCalledTimes(2);
    const upsert = queryRaw.mock.calls[1]?.[0] as {
      strings?: readonly string[];
    };
    const renderedSql = upsert.strings?.join(" ") ?? "";
    expect(renderedSql).toContain("ON CONFLICT");
    expect(renderedSql).toContain("GREATEST");
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      transaction,
      expect.objectContaining({
        eventType: "conversation.opened",
        sourceEventKey: "conversation:conversation-1:opened:1",
      }),
    );
  });

  it("returns undefined when outbound activity has no tenant contact", async () => {
    const contactFindUnique = jest.fn().mockResolvedValue(null);
    const queryRaw = jest.fn();

    const result = await service.recordOutbound(
      {
        contact: { findUnique: contactFindUnique },
        $queryRaw: queryRaw,
      } as never,
      {
        tenantId: "tenant-1",
        senderId: "sender-1",
        phone: "96170123456",
        messageType: MessageType.TEXT,
        occurredAt: new Date(),
      },
    );

    expect(result).toBeUndefined();
    expect(queryRaw).not.toHaveBeenCalled();
    expect(fanoutEnqueue).not.toHaveBeenCalled();
  });
});
