import { jest } from "@jest/globals";
import {
  CampaignRecipientStatus,
  CampaignStatus,
} from "../src/generated/prisma/client.js";
import { CampaignsService } from "../src/campaigns/campaigns.service.js";

const TENANT_ID = "123e4567-e89b-42d3-a456-426614174000";
const CAMPAIGN_ID = "0f4ee5b2-f6ec-4cb2-b245-5799d1b40dce";
const TEMPLATE_ID = "31ee3b2f-5fbd-44bb-a4aa-b252a3a66c12";
const SENDER_ID = "1b7d45aa-b4df-47d9-b130-8c454faaf74b";

describe("campaign client-webhook lifecycle", () => {
  const rootCampaignFindFirst = jest.fn();
  const rootRecipientGroupBy = jest.fn();
  const transaction = jest.fn();

  const txQueryRaw = jest.fn();
  const txCampaignFindFirst = jest.fn();
  const txCampaignFindUnique = jest.fn();
  const txCampaignUpdate = jest.fn();
  const txCampaignUpdateMany = jest.fn();
  const txContactFindMany = jest.fn();
  const txRecipientCreateMany = jest.fn();
  const txRecipientUpdateMany = jest.fn();

  const fanoutEnqueue = jest.fn();

  const tx = {
    $queryRaw: txQueryRaw,
    campaign: {
      findFirst: txCampaignFindFirst,
      findUnique: txCampaignFindUnique,
      update: txCampaignUpdate,
      updateMany: txCampaignUpdateMany,
    },
    contact: { findMany: txContactFindMany },
    campaignRecipient: {
      createMany: txRecipientCreateMany,
      updateMany: txRecipientUpdateMany,
    },
  };

  const prisma = {
    campaign: {
      findFirst: rootCampaignFindFirst,
    },
    campaignRecipient: {
      groupBy: rootRecipientGroupBy,
    },
    $transaction: transaction,
  };

  const service = new CampaignsService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    { enqueue: fanoutEnqueue } as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    transaction.mockImplementation(
      async (
        callback: (client: typeof tx) => Promise<unknown>,
      ) => callback(tx),
    );
    txRecipientCreateMany.mockResolvedValue({ count: 0 });
    txRecipientUpdateMany.mockResolvedValue({ count: 0 });
    fanoutEnqueue.mockResolvedValue(1);
  });

  it("emits campaign.started inside an immediate launch transaction", async () => {
    const nowCampaign = {
      id: CAMPAIGN_ID,
      tenantId: TENANT_ID,
      senderId: SENDER_ID,
      templateId: TEMPLATE_ID,
      status: CampaignStatus.DRAFT,
      snapshotAt: null,
      scheduledAt: null,
      startedAt: null,
      completedAt: null,
      totalRecipients: 0,
      audience: { allOptedIn: true },
      sender: { id: SENDER_ID, active: true, wabaId: "waba-1" },
      template: {
        id: TEMPLATE_ID,
        status: "APPROVED",
        category: "MARKETING",
        wabaId: "waba-1",
      },
    };
    txQueryRaw.mockResolvedValue([{ id: CAMPAIGN_ID }]);
    txCampaignFindFirst.mockResolvedValue(nowCampaign);
    txContactFindMany.mockResolvedValue([
      { id: "11111111-1111-4111-8111-111111111111" },
    ]);
    txCampaignUpdate.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        ...nowCampaign,
        ...data,
      }),
    );

    const result = await service.launch(TENANT_ID, CAMPAIGN_ID);

    expect(result.status).toBe(CampaignStatus.RUNNING);
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        tenantId: TENANT_ID,
        eventType: "campaign.started",
        sourceEventKey: `campaign:${CAMPAIGN_ID}:campaign.started`,
        data: {
          campaignId: CAMPAIGN_ID,
          status: CampaignStatus.RUNNING,
          totalRecipients: 1,
        },
      }),
    );
  });

  it("emits campaign.completed when launch snapshots an empty audience", async () => {
    const campaign = {
      id: CAMPAIGN_ID,
      tenantId: TENANT_ID,
      senderId: SENDER_ID,
      templateId: TEMPLATE_ID,
      status: CampaignStatus.DRAFT,
      snapshotAt: null,
      scheduledAt: null,
      startedAt: null,
      completedAt: null,
      totalRecipients: 0,
      audience: { allOptedIn: true },
      sender: { id: SENDER_ID, active: true, wabaId: "waba-1" },
      template: {
        id: TEMPLATE_ID,
        status: "APPROVED",
        category: "MARKETING",
        wabaId: "waba-1",
      },
    };
    txQueryRaw.mockResolvedValue([{ id: CAMPAIGN_ID }]);
    txCampaignFindFirst.mockResolvedValue(campaign);
    txContactFindMany.mockResolvedValue([]);
    txCampaignUpdate.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        ...campaign,
        ...data,
      }),
    );

    const result = await service.launch(TENANT_ID, CAMPAIGN_ID);

    expect(result.status).toBe(CampaignStatus.COMPLETED);
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: "campaign.completed",
        sourceEventKey: `campaign:${CAMPAIGN_ID}:campaign.completed`,
        data: {
          campaignId: CAMPAIGN_ID,
          status: CampaignStatus.COMPLETED,
          totalRecipients: 0,
        },
      }),
    );
  });

  it("promotes scheduled campaigns and emits started events in the same transaction", async () => {
    const startedAt = new Date("2026-10-06T01:00:00.000Z");
    txQueryRaw.mockResolvedValue([
      {
        id: CAMPAIGN_ID,
        tenantId: TENANT_ID,
        startedAt,
        totalRecipients: 25,
      },
    ]);

    await expect(
      service.promoteScheduledCampaigns(startedAt),
    ).resolves.toBe(1);

    const sql = txQueryRaw.mock.calls[0]?.[0] as {
      strings?: readonly string[];
    };
    expect(sql.strings?.join(" ") ?? "").toContain(
      '"status" = \'RUNNING\'::"CampaignStatus"',
    );
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      tx,
      {
        tenantId: TENANT_ID,
        eventType: "campaign.started",
        sourceEventKey: `campaign:${CAMPAIGN_ID}:campaign.started`,
        occurredAt: startedAt,
        data: {
          campaignId: CAMPAIGN_ID,
          status: CampaignStatus.RUNNING,
          totalRecipients: 25,
        },
      },
    );
  });

  it("emits completed only when the RUNNING terminal transition wins", async () => {
    rootRecipientGroupBy.mockResolvedValue([
      {
        status: CampaignRecipientStatus.QUEUED,
        _count: { _all: 3 },
      },
    ]);
    txCampaignUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    txCampaignFindUnique.mockResolvedValue({
      tenantId: TENANT_ID,
      totalRecipients: 3,
    });

    await service.refreshStats(CAMPAIGN_ID);

    expect(fanoutEnqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: "campaign.completed",
        sourceEventKey: `campaign:${CAMPAIGN_ID}:campaign.completed`,
      }),
    );
  });

  it("does not emit completed if another lifecycle transition wins the race", async () => {
    rootRecipientGroupBy.mockResolvedValue([
      {
        status: CampaignRecipientStatus.QUEUED,
        _count: { _all: 3 },
      },
    ]);
    txCampaignUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await service.refreshStats(CAMPAIGN_ID);

    expect(fanoutEnqueue).not.toHaveBeenCalled();
    expect(txCampaignFindUnique).not.toHaveBeenCalled();
  });

  it("emits failed only after the campaign transition succeeds", async () => {
    txCampaignUpdateMany.mockResolvedValue({ count: 1 });
    txCampaignFindUnique.mockResolvedValue({
      tenantId: TENANT_ID,
      totalRecipients: 12,
    });

    await expect(
      service.failCampaign(CAMPAIGN_ID, "Template disabled"),
    ).resolves.toBe(true);

    expect(fanoutEnqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: "campaign.failed",
        sourceEventKey: `campaign:${CAMPAIGN_ID}:campaign.failed`,
        data: {
          campaignId: CAMPAIGN_ID,
          status: CampaignStatus.FAILED,
          totalRecipients: 12,
        },
      }),
    );
    expect(JSON.stringify(fanoutEnqueue.mock.calls)).not.toContain(
      "Template disabled",
    );
  });

  it("does not emit failed when the transition loses a race", async () => {
    txCampaignUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      service.failCampaign(CAMPAIGN_ID, "Template disabled"),
    ).resolves.toBe(false);

    expect(fanoutEnqueue).not.toHaveBeenCalled();
  });

  it("emits cancelled inside the successful cancellation transaction", async () => {
    const existing = {
      id: CAMPAIGN_ID,
      tenantId: TENANT_ID,
      status: CampaignStatus.RUNNING,
      totalRecipients: 17,
    };
    rootCampaignFindFirst
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce({
        ...existing,
        status: CampaignStatus.CANCELLED,
      });
    txCampaignUpdateMany.mockResolvedValue({ count: 1 });

    const refreshSpy = jest
      .spyOn(service, "refreshStats")
      .mockResolvedValueOnce();

    const result = await service.cancel(TENANT_ID, CAMPAIGN_ID);

    expect(result.status).toBe(CampaignStatus.CANCELLED);
    expect(fanoutEnqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: "campaign.cancelled",
        sourceEventKey: `campaign:${CAMPAIGN_ID}:campaign.cancelled`,
        data: {
          campaignId: CAMPAIGN_ID,
          status: CampaignStatus.CANCELLED,
          totalRecipients: 17,
        },
      }),
    );

    refreshSpy.mockRestore();
  });

  it("emits started on resume only when the campaign has never started before", async () => {
    const paused = {
      id: CAMPAIGN_ID,
      tenantId: TENANT_ID,
      status: CampaignStatus.PAUSED,
      scheduledAt: null,
      startedAt: null,
      totalRecipients: 9,
    };
    rootCampaignFindFirst
      .mockResolvedValueOnce(paused)
      .mockResolvedValueOnce({
        ...paused,
        status: CampaignStatus.RUNNING,
        startedAt: new Date(),
      });
    txCampaignUpdateMany.mockResolvedValue({ count: 1 });

    await service.resume(TENANT_ID, CAMPAIGN_ID);

    expect(fanoutEnqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventType: "campaign.started",
        sourceEventKey: `campaign:${CAMPAIGN_ID}:campaign.started`,
      }),
    );
  });

  it("does not duplicate started on resume after a prior run", async () => {
    const paused = {
      id: CAMPAIGN_ID,
      tenantId: TENANT_ID,
      status: CampaignStatus.PAUSED,
      scheduledAt: null,
      startedAt: new Date("2026-10-05T10:00:00.000Z"),
      totalRecipients: 9,
    };
    rootCampaignFindFirst
      .mockResolvedValueOnce(paused)
      .mockResolvedValueOnce({
        ...paused,
        status: CampaignStatus.RUNNING,
      });
    txCampaignUpdateMany.mockResolvedValue({ count: 1 });

    await service.resume(TENANT_ID, CAMPAIGN_ID);

    expect(fanoutEnqueue).not.toHaveBeenCalled();
  });
});
