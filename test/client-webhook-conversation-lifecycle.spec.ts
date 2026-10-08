import { jest } from "@jest/globals";
import {
  ConversationPriority,
  ConversationStatus,
} from "../src/generated/prisma/client.js";
import { InboxService } from "../src/inbox/inbox.service.js";

describe("InboxService conversation lifecycle webhooks", () => {
  const queryRaw = jest.fn();
  const conversationFindFirst = jest.fn();
  const conversationUpdate = jest.fn();
  const auditCreate = jest.fn();
  const transaction = jest.fn();
  const fanoutEnqueue = jest.fn();

  const transactionClient = {
    $queryRaw: queryRaw,
    conversation: {
      findFirst: conversationFindFirst,
      update: conversationUpdate,
    },
    auditLog: { create: auditCreate },
  };

  const prisma = {
    $transaction: transaction,
  };

  const service = new InboxService(
    prisma as never,
    { enqueue: fanoutEnqueue } as never,
  );

  const principal = {
    tenantId: "11111111-1111-4111-8111-111111111111",
    apiKeyId: "22222222-2222-4222-8222-222222222222",
    scopes: ["inbox:read", "inbox:write"],
  };

  const conversationId = "33333333-3333-4333-8333-333333333333";

  beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation(
      async (callback: (client: typeof transactionClient) => Promise<unknown>) =>
        callback(transactionClient),
    );
    queryRaw.mockResolvedValue([{ id: conversationId }]);
    auditCreate.mockResolvedValue({});
    fanoutEnqueue.mockResolvedValue(1);
  });

  it("increments lifecycle revision and emits resolved inside the update transaction", async () => {
    conversationFindFirst.mockResolvedValue({
      id: conversationId,
      tenantId: principal.tenantId,
      status: ConversationStatus.OPEN,
      lifecycleRevision: 1,
      priority: ConversationPriority.NORMAL,
      assignedAgentId: null,
      teamAssignment: null,
    });
    conversationUpdate.mockResolvedValue({
      id: conversationId,
      tenantId: principal.tenantId,
      status: ConversationStatus.RESOLVED,
      lifecycleRevision: 2,
      priority: ConversationPriority.NORMAL,
      assignedAgentId: null,
      teamAssignment: null,
      resolvedAt: new Date(),
    });

    await service.updateConversation(
      principal as never,
      conversationId,
      { status: ConversationStatus.RESOLVED },
      { ipAddress: "203.0.113.10" },
    );

    expect(conversationUpdate).toHaveBeenCalledWith({
      where: { id: conversationId },
      data: expect.objectContaining({
        status: ConversationStatus.RESOLVED,
        resolvedAt: expect.any(Date),
        lifecycleRevision: { increment: 1 },
      }),
      include: expect.any(Object),
    });
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      transactionClient,
      expect.objectContaining({
        tenantId: principal.tenantId,
        eventType: "conversation.resolved",
        sourceEventKey:
          `conversation:${conversationId}:resolved:2`,
        data: expect.objectContaining({
          conversationId,
          status: ConversationStatus.RESOLVED,
          lifecycleRevision: 2,
        }),
      }),
    );
  });

  it("does not create another lifecycle event when status stays RESOLVED", async () => {
    conversationFindFirst.mockResolvedValue({
      id: conversationId,
      tenantId: principal.tenantId,
      status: ConversationStatus.RESOLVED,
      lifecycleRevision: 2,
      priority: ConversationPriority.NORMAL,
      assignedAgentId: null,
      teamAssignment: null,
    });
    conversationUpdate.mockResolvedValue({
      id: conversationId,
      tenantId: principal.tenantId,
      status: ConversationStatus.RESOLVED,
      lifecycleRevision: 2,
      priority: ConversationPriority.NORMAL,
      assignedAgentId: null,
      teamAssignment: null,
      resolvedAt: new Date(),
    });

    await service.updateConversation(
      principal as never,
      conversationId,
      { status: ConversationStatus.RESOLVED },
    );

    expect(conversationUpdate).toHaveBeenCalledWith({
      where: { id: conversationId },
      data: expect.not.objectContaining({
        lifecycleRevision: expect.anything(),
      }),
      include: expect.any(Object),
    });
    expect(fanoutEnqueue).not.toHaveBeenCalled();
  });

  it("increments revision and emits opened when an explicit update reactivates a resolved conversation", async () => {
    conversationFindFirst.mockResolvedValue({
      id: conversationId,
      tenantId: principal.tenantId,
      status: ConversationStatus.RESOLVED,
      lifecycleRevision: 2,
      priority: ConversationPriority.NORMAL,
      assignedAgentId: null,
      teamAssignment: null,
    });
    conversationUpdate.mockResolvedValue({
      id: conversationId,
      tenantId: principal.tenantId,
      status: ConversationStatus.OPEN,
      lifecycleRevision: 3,
      priority: ConversationPriority.NORMAL,
      assignedAgentId: null,
      teamAssignment: null,
      resolvedAt: null,
    });

    await service.updateConversation(
      principal as never,
      conversationId,
      { status: ConversationStatus.OPEN },
    );

    expect(fanoutEnqueue).toHaveBeenCalledWith(
      transactionClient,
      expect.objectContaining({
        eventType: "conversation.opened",
        sourceEventKey:
          `conversation:${conversationId}:opened:3`,
        data: expect.objectContaining({
          lifecycleRevision: 3,
          status: ConversationStatus.OPEN,
        }),
      }),
    );
  });
});
