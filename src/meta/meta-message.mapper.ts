import { MessageType } from "../generated/prisma/client.js";
import { normalizeMediaPayload } from "../messages/media-payload.util.js";
import {
  normalizeRichMessagePayload,
  type NormalizedContactPayload,
  type NormalizedInteractivePayload,
  type NormalizedLocationPayload,
} from "../messages/rich-message-payload.util.js";

interface OutboundMessageRecord {
  type: MessageType;
  to: string | null;
  payload: unknown;
}

interface MetaMediaObject {
  id?: string;
  link?: string;
  caption?: string;
  filename?: string;
}

interface MetaContact {
  name: {
    formatted_name: string;
    first_name?: string;
    middle_name?: string;
    last_name?: string;
    prefix?: string;
    suffix?: string;
  };
  phones?: Array<{ phone?: string; wa_id?: string; type?: string }>;
  emails?: Array<{ email: string; type?: string }>;
  addresses?: Array<{
    street?: string;
    city?: string;
    state?: string;
    zip?: string;
    country?: string;
    country_code?: string;
    type?: string;
  }>;
  urls?: Array<{ url: string; type?: string }>;
  org?: { company?: string; department?: string; title?: string };
  birthday?: string;
}

type MetaInteractive =
  | {
      type: "button";
      header?: { type: "text"; text: string };
      body: { text: string };
      footer?: { text: string };
      action: {
        buttons: Array<{
          type: "reply";
          reply: { id: string; title: string };
        }>;
      };
    }
  | {
      type: "list";
      header?: { type: "text"; text: string };
      body: { text: string };
      footer?: { text: string };
      action: {
        button: string;
        sections: Array<{
          title?: string;
          rows: Array<{ id: string; title: string; description?: string }>;
        }>;
      };
    };

interface MetaMessagePayload {
  messaging_product: "whatsapp";
  recipient_type: "individual";
  to: string;
  type:
    | "text"
    | "template"
    | "image"
    | "video"
    | "audio"
    | "document"
    | "location"
    | "contacts"
    | "interactive";
  text?: {
    body: string;
    preview_url?: boolean;
  };
  template?: {
    name: string;
    language: { code: string };
    components?: unknown[];
  };
  image?: MetaMediaObject;
  video?: MetaMediaObject;
  audio?: MetaMediaObject;
  document?: MetaMediaObject;
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  };
  contacts?: MetaContact[];
  interactive?: MetaInteractive;
}

export function mapMessageToMetaPayload(message: OutboundMessageRecord): MetaMessagePayload {
  const to = normalizeRecipient(message.to);
  const payload = asObject(message.payload);

  switch (message.type) {
    case MessageType.TEXT:
      return mapTextMessage(to, payload);
    case MessageType.TEMPLATE:
      return mapTemplateMessage(to, payload);
    case MessageType.IMAGE:
      return mapMediaMessage(to, "IMAGE", payload);
    case MessageType.VIDEO:
      return mapMediaMessage(to, "VIDEO", payload);
    case MessageType.AUDIO:
      return mapMediaMessage(to, "AUDIO", payload);
    case MessageType.DOCUMENT:
      return mapMediaMessage(to, "DOCUMENT", payload);
    case MessageType.LOCATION:
      return mapLocationMessage(to, payload);
    case MessageType.CONTACT:
      return mapContactMessage(to, payload);
    case MessageType.INTERACTIVE:
      return mapInteractiveMessage(to, payload);
    default:
      throw new Error(`Unsupported outbound message type: ${message.type}`);
  }
}

function mapTextMessage(to: string, payload: Record<string, unknown>): MetaMessagePayload {
  const body = payload.body;
  if (typeof body !== "string" || body.trim().length === 0) {
    throw new Error("TEXT payload requires a non-empty 'body' string");
  }

  const previewUrl = payload.previewUrl;
  if (previewUrl !== undefined && typeof previewUrl !== "boolean") {
    throw new Error("TEXT payload 'previewUrl' must be a boolean when provided");
  }

  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "text",
    text: {
      body,
      ...(typeof previewUrl === "boolean" ? { preview_url: previewUrl } : {}),
    },
  };
}

function mapTemplateMessage(to: string, payload: Record<string, unknown>): MetaMessagePayload {
  const name = payload.name;
  const language = payload.language;
  const components = payload.components;

  if (typeof name !== "string" || name.trim().length === 0) {
    throw new Error("TEMPLATE payload requires a non-empty 'name' string");
  }

  if (typeof language !== "string" || language.trim().length === 0) {
    throw new Error("TEMPLATE payload requires a non-empty 'language' string");
  }

  if (components !== undefined && !Array.isArray(components)) {
    throw new Error("TEMPLATE payload 'components' must be an array when provided");
  }

  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "template",
    template: {
      name,
      language: { code: language },
      ...(Array.isArray(components) ? { components } : {}),
    },
  };
}

function mapMediaMessage(
  to: string,
  type: "IMAGE" | "VIDEO" | "AUDIO" | "DOCUMENT",
  payload: Record<string, unknown>,
): MetaMessagePayload {
  const media = normalizeMediaPayload(type, payload);

  switch (type) {
    case "IMAGE":
      return {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "image",
        image: media,
      };
    case "VIDEO":
      return {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "video",
        video: media,
      };
    case "AUDIO":
      return {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "audio",
        audio: media,
      };
    case "DOCUMENT":
      return {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "document",
        document: media,
      };
  }
}

function mapLocationMessage(to: string, payload: Record<string, unknown>): MetaMessagePayload {
  const location = normalizeRichMessagePayload("LOCATION", payload) as NormalizedLocationPayload;
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "location",
    location: {
      latitude: location.latitude,
      longitude: location.longitude,
      ...(location.name ? { name: location.name } : {}),
      ...(location.address ? { address: location.address } : {}),
    },
  };
}

function mapContactMessage(to: string, payload: Record<string, unknown>): MetaMessagePayload {
  const normalized = normalizeRichMessagePayload("CONTACT", payload) as NormalizedContactPayload;
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "contacts",
    contacts: normalized.contacts.map((contact) => ({
      name: {
        formatted_name: contact.name.formattedName,
        ...(contact.name.firstName ? { first_name: contact.name.firstName } : {}),
        ...(contact.name.middleName ? { middle_name: contact.name.middleName } : {}),
        ...(contact.name.lastName ? { last_name: contact.name.lastName } : {}),
        ...(contact.name.prefix ? { prefix: contact.name.prefix } : {}),
        ...(contact.name.suffix ? { suffix: contact.name.suffix } : {}),
      },
      ...(contact.phones
        ? {
            phones: contact.phones.map((phone) => ({
              ...(phone.phone ? { phone: phone.phone } : {}),
              ...(phone.waId ? { wa_id: phone.waId } : {}),
              ...(phone.type ? { type: phone.type } : {}),
            })),
          }
        : {}),
      ...(contact.emails ? { emails: contact.emails } : {}),
      ...(contact.addresses
        ? {
            addresses: contact.addresses.map((address) => ({
              ...(address.street ? { street: address.street } : {}),
              ...(address.city ? { city: address.city } : {}),
              ...(address.state ? { state: address.state } : {}),
              ...(address.zip ? { zip: address.zip } : {}),
              ...(address.country ? { country: address.country } : {}),
              ...(address.countryCode ? { country_code: address.countryCode } : {}),
              ...(address.type ? { type: address.type } : {}),
            })),
          }
        : {}),
      ...(contact.urls ? { urls: contact.urls } : {}),
      ...(contact.org ? { org: contact.org } : {}),
      ...(contact.birthday ? { birthday: contact.birthday } : {}),
    })),
  };
}

function mapInteractiveMessage(to: string, payload: Record<string, unknown>): MetaMessagePayload {
  const interactive = normalizeRichMessagePayload(
    "INTERACTIVE",
    payload,
  ) as NormalizedInteractivePayload;

  if (interactive.kind === "BUTTON") {
    return {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      type: "interactive",
      interactive: {
        type: "button",
        ...(interactive.headerText
          ? { header: { type: "text" as const, text: interactive.headerText } }
          : {}),
        body: { text: interactive.body },
        ...(interactive.footerText ? { footer: { text: interactive.footerText } } : {}),
        action: {
          buttons: interactive.buttons.map((button) => ({
            type: "reply" as const,
            reply: { id: button.id, title: button.title },
          })),
        },
      },
    };
  }

  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "interactive",
    interactive: {
      type: "list",
      ...(interactive.headerText
        ? { header: { type: "text" as const, text: interactive.headerText } }
        : {}),
      body: { text: interactive.body },
      ...(interactive.footerText ? { footer: { text: interactive.footerText } } : {}),
      action: {
        button: interactive.buttonText,
        sections: interactive.sections,
      },
    },
  };
}

function normalizeRecipient(value: string | null): string {
  if (!value) {
    throw new Error("Outbound message recipient is required");
  }

  const normalized = value.replace(/\D/g, "");
  if (normalized.length < 8 || normalized.length > 15) {
    throw new Error("Outbound message recipient must be a valid international phone number");
  }

  return normalized;
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Message payload must be an object");
  }

  return value as Record<string, unknown>;
}
