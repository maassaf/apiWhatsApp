import { jest } from "@jest/globals";
import { BadRequestException } from "@nestjs/common";
import { MessageTrafficClass, MessageType } from "../src/generated/prisma/client.js";
import { OutboundMessageType } from "../src/messages/dto/create-message.dto.js";
import { MessagesService } from "../src/messages/messages.service.js";

describe("MessagesService rich message validation", () => {
  const messageFindFirst = jest.fn();
  const messageCreate = jest.fn();
  const outboxCreate = jest.fn();
  const transaction = jest.fn();
  const assertAllowed = jest.fn();
  const resolveForTenant = jest.fn();
  const assertApproved = jest.fn();

  const service = new MessagesService(
    {
      message: { findFirst: messageFindFirst },
      $transaction: transaction,
    } as never,
    { assertAllowed } as never,
    { resolveForTenant } as never,
    { assertApproved } as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    messageFindFirst.mockResolvedValue(null);
    assertAllowed.mockResolvedValue(undefined);
    resolveForTenant.mockResolvedValue({ id: "sender-1", wabaId: "waba-1" });
    transaction.mockImplementation(
      async (callback: (client: unknown) => Promise<unknown>) =>
        callback({
          message: { create: messageCreate },
          outboxEvent: { create: outboxCreate },
        }),
    );
    outboxCreate.mockResolvedValue({});
  });

  it("rejects invalid location coordinates before persistence", async () => {
    await expect(
      service.create("tenant-1", {
        to: "+96170123456",
        type: OutboundMessageType.LOCATION,
        payload: {
          latitude: 100,
          longitude: 35.5,
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(transaction).not.toHaveBeenCalled();
    expect(messageCreate).not.toHaveBeenCalled();
    expect(outboxCreate).not.toHaveBeenCalled();
  });

  it("persists a normalized location as transactional traffic", async () => {
    messageCreate.mockResolvedValue({ id: "message-1" });

    await service.create("tenant-1", {
      to: "+96170123456",
      type: OutboundMessageType.LOCATION,
      payload: {
        latitude: 33.8938,
        longitude: 35.5018,
        name: " Beirut ",
      },
    });

    expect(messageCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: MessageType.LOCATION,
        trafficClass: MessageTrafficClass.TRANSACTIONAL,
        payload: {
          latitude: 33.8938,
          longitude: 35.5018,
          name: "Beirut",
        },
      }),
    });
  });

  it("rejects interactive payloads that exceed Meta reply-button limits", async () => {
    await expect(
      service.create("tenant-1", {
        to: "+96170123456",
        type: OutboundMessageType.INTERACTIVE,
        payload: {
          kind: "BUTTON",
          body: "Choose",
          buttons: [
            { id: "1", title: "One" },
            { id: "2", title: "Two" },
            { id: "3", title: "Three" },
            { id: "4", title: "Four" },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(transaction).not.toHaveBeenCalled();
  });

  it("persists normalized interactive messages through the normal outbox path", async () => {
    messageCreate.mockResolvedValue({ id: "message-2" });

    await service.create("tenant-1", {
      to: "+96170123456",
      type: OutboundMessageType.INTERACTIVE,
      payload: {
        kind: "button",
        body: " Confirm? ",
        buttons: [{ id: " yes ", title: " Yes " }],
      },
    });

    expect(messageCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: MessageType.INTERACTIVE,
        trafficClass: MessageTrafficClass.TRANSACTIONAL,
        payload: {
          kind: "BUTTON",
          body: "Confirm?",
          buttons: [{ id: "yes", title: "Yes" }],
        },
      }),
    });
    expect(outboxCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        aggregateId: "message-2",
        payload: {
          messageId: "message-2",
          trafficClass: MessageTrafficClass.TRANSACTIONAL,
        },
      }),
    });
    expect(assertApproved).not.toHaveBeenCalled();
  });
});
