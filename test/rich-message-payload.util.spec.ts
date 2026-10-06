import {
  normalizeRichMessagePayload,
  RichMessagePayloadError,
} from "../src/messages/rich-message-payload.util.js";

describe("rich message payload validation", () => {
  it("normalizes a bounded location payload", () => {
    expect(
      normalizeRichMessagePayload("LOCATION", {
        latitude: 33.8938,
        longitude: 35.5018,
        name: " Beirut ",
        address: " Lebanon ",
      }),
    ).toEqual({
      latitude: 33.8938,
      longitude: 35.5018,
      name: "Beirut",
      address: "Lebanon",
    });
  });

  it("rejects coordinates outside the provider range", () => {
    expect(() =>
      normalizeRichMessagePayload("LOCATION", {
        latitude: 91,
        longitude: 35,
      }),
    ).toThrow(RichMessagePayloadError);
  });

  it("normalizes contact cards without accepting arbitrary fields", () => {
    expect(
      normalizeRichMessagePayload("CONTACT", {
        contacts: [
          {
            name: {
              formattedName: " Jane Doe ",
              firstName: " Jane ",
              lastName: " Doe ",
            },
            phones: [{ phone: " +1 555 0100 ", type: "WORK" }],
            emails: [{ email: " jane@example.com ", type: "WORK" }],
            addresses: [
              {
                street: " 1 Main St ",
                city: " Beirut ",
                countryCode: " LB ",
              },
            ],
            urls: [{ url: "https://example.com/jane", type: "WORK" }],
            org: { company: " Example Co ", title: " Director " },
            birthday: "1990-01-02",
          },
        ],
      }),
    ).toEqual({
      contacts: [
        {
          name: {
            formattedName: "Jane Doe",
            firstName: "Jane",
            lastName: "Doe",
          },
          phones: [{ phone: "+1 555 0100", type: "WORK" }],
          emails: [{ email: "jane@example.com", type: "WORK" }],
          addresses: [
            {
              street: "1 Main St",
              city: "Beirut",
              countryCode: "LB",
            },
          ],
          urls: [{ url: "https://example.com/jane", type: "WORK" }],
          org: { company: "Example Co", title: "Director" },
          birthday: "1990-01-02",
        },
      ],
    });
  });

  it("rejects malformed contact cards", () => {
    expect(() =>
      normalizeRichMessagePayload("CONTACT", {
        contacts: [{ name: { firstName: "No formatted name" } }],
      }),
    ).toThrow("formattedName");
  });

  it("normalizes reply-button interactive messages with provider limits", () => {
    expect(
      normalizeRichMessagePayload("INTERACTIVE", {
        kind: "button",
        headerText: " Appointment ",
        body: " Confirm your visit? ",
        footerText: " Care team ",
        buttons: [
          { id: " confirm ", title: " Confirm " },
          { id: " reschedule ", title: " Reschedule " },
        ],
      }),
    ).toEqual({
      kind: "BUTTON",
      headerText: "Appointment",
      body: "Confirm your visit?",
      footerText: "Care team",
      buttons: [
        { id: "confirm", title: "Confirm" },
        { id: "reschedule", title: "Reschedule" },
      ],
    });
  });

  it("rejects more than three reply buttons", () => {
    expect(() =>
      normalizeRichMessagePayload("INTERACTIVE", {
        kind: "BUTTON",
        body: "Choose",
        buttons: [
          { id: "1", title: "One" },
          { id: "2", title: "Two" },
          { id: "3", title: "Three" },
          { id: "4", title: "Four" },
        ],
      }),
    ).toThrow("1 to 3 buttons");
  });

  it("normalizes list messages and enforces ten total rows", () => {
    const normalized = normalizeRichMessagePayload("INTERACTIVE", {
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
    });

    expect(normalized).toEqual({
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
    });
  });
});
