import { MessageType } from "../src/generated/prisma/client.js";
import { mapMessageToMetaPayload } from "../src/meta/meta-message.mapper.js";

describe("mapMessageToMetaPayload", () => {
  it("maps a provider-neutral text message to the Meta payload", () => {
    const result = mapMessageToMetaPayload({
      type: MessageType.TEXT,
      to: "+961 70 123 456",
      payload: {
        body: "Order 48291 has been confirmed.",
        previewUrl: false,
      },
    });

    expect(result).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "text",
      text: {
        body: "Order 48291 has been confirmed.",
        preview_url: false,
      },
    });
  });

  it("maps a template message and preserves Meta template components", () => {
    const components = [
      {
        type: "body",
        parameters: [{ type: "text", text: "48291" }],
      },
    ];

    const result = mapMessageToMetaPayload({
      type: MessageType.TEMPLATE,
      to: "+96170123456",
      payload: {
        name: "order_confirmation",
        language: "en_US",
        components,
      },
    });

    expect(result).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "template",
      template: {
        name: "order_confirmation",
        language: { code: "en_US" },
        components,
      },
    });
  });

  it("maps an image link and caption", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.IMAGE,
        to: "+96170123456",
        payload: {
          link: "https://cdn.example.com/delivery.jpg?token=abc",
          caption: "Delivery photo",
        },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "image",
      image: {
        link: "https://cdn.example.com/delivery.jpg?token=abc",
        caption: "Delivery photo",
      },
    });
  });

  it("maps a video media id", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.VIDEO,
        to: "+96170123456",
        payload: { id: "video-media-id" },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "video",
      video: { id: "video-media-id" },
    });
  });

  it("maps an audio media id without unsupported caption fields", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.AUDIO,
        to: "+96170123456",
        payload: { id: "audio-media-id" },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "audio",
      audio: { id: "audio-media-id" },
    });
  });

  it("maps a document link with caption and filename", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.DOCUMENT,
        to: "+96170123456",
        payload: {
          link: "https://cdn.example.com/invoice.pdf",
          caption: "Invoice 48291",
          filename: "invoice-48291.pdf",
        },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "document",
      document: {
        link: "https://cdn.example.com/invoice.pdf",
        caption: "Invoice 48291",
        filename: "invoice-48291.pdf",
      },
    });
  });


  it("maps a location message", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.LOCATION,
        to: "+96170123456",
        payload: {
          latitude: 33.8938,
          longitude: 35.5018,
          name: "Beirut",
          address: "Lebanon",
        },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "location",
      location: {
        latitude: 33.8938,
        longitude: 35.5018,
        name: "Beirut",
        address: "Lebanon",
      },
    });
  });

  it("maps a provider-neutral contact card to Meta field names", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.CONTACT,
        to: "+96170123456",
        payload: {
          contacts: [
            {
              name: {
                formattedName: "Jane Doe",
                firstName: "Jane",
                lastName: "Doe",
              },
              phones: [{ phone: "+15550100", waId: "15550100", type: "WORK" }],
              addresses: [{ city: "Beirut", countryCode: "LB" }],
            },
          ],
        },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "contacts",
      contacts: [
        {
          name: {
            formatted_name: "Jane Doe",
            first_name: "Jane",
            last_name: "Doe",
          },
          phones: [{ phone: "+15550100", wa_id: "15550100", type: "WORK" }],
          addresses: [{ city: "Beirut", country_code: "LB" }],
        },
      ],
    });
  });

  it("maps interactive reply buttons", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.INTERACTIVE,
        to: "+96170123456",
        payload: {
          kind: "BUTTON",
          headerText: "Appointment",
          body: "Confirm your visit?",
          footerText: "Care team",
          buttons: [
            { id: "confirm", title: "Confirm" },
            { id: "reschedule", title: "Reschedule" },
          ],
        },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "interactive",
      interactive: {
        type: "button",
        header: { type: "text", text: "Appointment" },
        body: { text: "Confirm your visit?" },
        footer: { text: "Care team" },
        action: {
          buttons: [
            { type: "reply", reply: { id: "confirm", title: "Confirm" } },
            { type: "reply", reply: { id: "reschedule", title: "Reschedule" } },
          ],
        },
      },
    });
  });

  it("maps interactive list messages", () => {
    expect(
      mapMessageToMetaPayload({
        type: MessageType.INTERACTIVE,
        to: "+96170123456",
        payload: {
          kind: "LIST",
          body: "Choose a service",
          buttonText: "Services",
          sections: [
            {
              title: "Care",
              rows: [
                { id: "telemed", title: "Telemedicine", description: "Video visit" },
                { id: "clinic", title: "Clinic visit" },
              ],
            },
          ],
        },
      }),
    ).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "96170123456",
      type: "interactive",
      interactive: {
        type: "list",
        body: { text: "Choose a service" },
        action: {
          button: "Services",
          sections: [
            {
              title: "Care",
              rows: [
                { id: "telemed", title: "Telemedicine", description: "Video visit" },
                { id: "clinic", title: "Clinic visit" },
              ],
            },
          ],
        },
      },
    });
  });

  it("rejects an invalid text payload before calling Meta", () => {
    expect(() =>
      mapMessageToMetaPayload({
        type: MessageType.TEXT,
        to: "+96170123456",
        payload: {},
      }),
    ).toThrow("TEXT payload requires a non-empty 'body' string");
  });

  it("rejects an invalid media payload before calling Meta", () => {
    expect(() =>
      mapMessageToMetaPayload({
        type: MessageType.IMAGE,
        to: "+96170123456",
        payload: { link: "http://cdn.example.com/image.jpg" },
      }),
    ).toThrow("IMAGE payload 'link' must be an absolute HTTPS URL");
  });

  it("rejects an invalid international recipient", () => {
    expect(() =>
      mapMessageToMetaPayload({
        type: MessageType.TEXT,
        to: "123",
        payload: { body: "Hello" },
      }),
    ).toThrow("Outbound message recipient must be a valid international phone number");
  });
});
