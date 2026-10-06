const RICH_MESSAGE_TYPES = ["LOCATION", "CONTACT", "INTERACTIVE"] as const;

export type RichMessageType = (typeof RICH_MESSAGE_TYPES)[number];

export interface NormalizedLocationPayload extends Record<string, unknown> {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
}

export interface NormalizedContactName extends Record<string, unknown> {
  formattedName: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  prefix?: string;
  suffix?: string;
}

export interface NormalizedContactPayload extends Record<string, unknown> {
  contacts: Array<{
    name: NormalizedContactName;
    phones?: Array<{ phone?: string; waId?: string; type?: string }>;
    emails?: Array<{ email: string; type?: string }>;
    addresses?: Array<{
      street?: string;
      city?: string;
      state?: string;
      zip?: string;
      country?: string;
      countryCode?: string;
      type?: string;
    }>;
    urls?: Array<{ url: string; type?: string }>;
    org?: { company?: string; department?: string; title?: string };
    birthday?: string;
  }>;
}

export interface NormalizedInteractiveButtonPayload extends Record<string, unknown> {
  kind: "BUTTON";
  body: string;
  headerText?: string;
  footerText?: string;
  buttons: Array<{ id: string; title: string }>;
}

export interface NormalizedInteractiveListPayload extends Record<string, unknown> {
  kind: "LIST";
  body: string;
  headerText?: string;
  footerText?: string;
  buttonText: string;
  sections: Array<{
    title?: string;
    rows: Array<{ id: string; title: string; description?: string }>;
  }>;
}

export type NormalizedInteractivePayload =
  | NormalizedInteractiveButtonPayload
  | NormalizedInteractiveListPayload;

export type NormalizedRichPayload =
  | NormalizedLocationPayload
  | NormalizedContactPayload
  | NormalizedInteractivePayload;

export class RichMessagePayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RichMessagePayloadError";
  }
}

export function isRichMessageType(value: string): value is RichMessageType {
  return RICH_MESSAGE_TYPES.includes(value as RichMessageType);
}

export function normalizeRichMessagePayload(type: string, input: unknown): NormalizedRichPayload {
  if (!isRichMessageType(type)) {
    throw new RichMessagePayloadError(`Unsupported rich message type: ${type}`);
  }

  const payload = asObject(input, `${type} payload`);
  switch (type) {
    case "LOCATION":
      return normalizeLocation(payload);
    case "CONTACT":
      return normalizeContacts(payload);
    case "INTERACTIVE":
      return normalizeInteractive(payload);
  }
}

function normalizeLocation(payload: Record<string, unknown>): NormalizedLocationPayload {
  assertAllowedKeys(payload, new Set(["latitude", "longitude", "name", "address"]), "LOCATION payload");
  const latitude = readNumber(payload.latitude, "LOCATION payload 'latitude'", -90, 90);
  const longitude = readNumber(payload.longitude, "LOCATION payload 'longitude'", -180, 180);
  const name = readOptionalString(payload.name, "LOCATION payload 'name'", 1000);
  const address = readOptionalString(payload.address, "LOCATION payload 'address'", 2000);

  return {
    latitude,
    longitude,
    ...(name ? { name } : {}),
    ...(address ? { address } : {}),
  };
}

function normalizeContacts(payload: Record<string, unknown>): NormalizedContactPayload {
  assertAllowedKeys(payload, new Set(["contacts"]), "CONTACT payload");
  if (!Array.isArray(payload.contacts) || payload.contacts.length === 0) {
    throw new RichMessagePayloadError("CONTACT payload 'contacts' must be a non-empty array");
  }
  if (payload.contacts.length > 20) {
    throw new RichMessagePayloadError("CONTACT payload 'contacts' cannot contain more than 20 entries");
  }

  return {
    contacts: payload.contacts.map((entry, index) => normalizeContact(entry, index)),
  };
}

function normalizeContact(input: unknown, index: number): NormalizedContactPayload["contacts"][number] {
  const label = `CONTACT payload contacts[${index}]`;
  const contact = asObject(input, label);
  assertAllowedKeys(
    contact,
    new Set(["name", "phones", "emails", "addresses", "urls", "org", "birthday"]),
    label,
  );

  const nameObject = asObject(contact.name, `${label}.name`);
  assertAllowedKeys(
    nameObject,
    new Set(["formattedName", "firstName", "middleName", "lastName", "prefix", "suffix"]),
    `${label}.name`,
  );

  const name: NormalizedContactName = {
    formattedName: readRequiredString(nameObject.formattedName, `${label}.name.formattedName`, 512),
  };
  copyOptionalString(name, "firstName", nameObject.firstName, `${label}.name.firstName`, 256);
  copyOptionalString(name, "middleName", nameObject.middleName, `${label}.name.middleName`, 256);
  copyOptionalString(name, "lastName", nameObject.lastName, `${label}.name.lastName`, 256);
  copyOptionalString(name, "prefix", nameObject.prefix, `${label}.name.prefix`, 64);
  copyOptionalString(name, "suffix", nameObject.suffix, `${label}.name.suffix`, 64);

  const phones = normalizeObjectArray(contact.phones, `${label}.phones`, 20, (entry, itemLabel) => {
    assertAllowedKeys(entry, new Set(["phone", "waId", "type"]), itemLabel);
    const phone = readOptionalString(entry.phone, `${itemLabel}.phone`, 64);
    const waId = readOptionalString(entry.waId, `${itemLabel}.waId`, 64);
    const type = readOptionalString(entry.type, `${itemLabel}.type`, 32);
    if (!phone && !waId) {
      throw new RichMessagePayloadError(`${itemLabel} requires 'phone' or 'waId'`);
    }
    return { ...(phone ? { phone } : {}), ...(waId ? { waId } : {}), ...(type ? { type } : {}) };
  });

  const emails = normalizeObjectArray(contact.emails, `${label}.emails`, 20, (entry, itemLabel) => {
    assertAllowedKeys(entry, new Set(["email", "type"]), itemLabel);
    const email = readRequiredString(entry.email, `${itemLabel}.email`, 320);
    const type = readOptionalString(entry.type, `${itemLabel}.type`, 32);
    return { email, ...(type ? { type } : {}) };
  });

  const addresses = normalizeObjectArray(
    contact.addresses,
    `${label}.addresses`,
    20,
    (entry, itemLabel) => {
      assertAllowedKeys(
        entry,
        new Set(["street", "city", "state", "zip", "country", "countryCode", "type"]),
        itemLabel,
      );
      const result: Record<string, string> = {};
      copyOptionalString(result, "street", entry.street, `${itemLabel}.street`, 512);
      copyOptionalString(result, "city", entry.city, `${itemLabel}.city`, 256);
      copyOptionalString(result, "state", entry.state, `${itemLabel}.state`, 256);
      copyOptionalString(result, "zip", entry.zip, `${itemLabel}.zip`, 64);
      copyOptionalString(result, "country", entry.country, `${itemLabel}.country`, 256);
      copyOptionalString(result, "countryCode", entry.countryCode, `${itemLabel}.countryCode`, 8);
      copyOptionalString(result, "type", entry.type, `${itemLabel}.type`, 32);
      if (Object.keys(result).length === 0) {
        throw new RichMessagePayloadError(`${itemLabel} cannot be empty`);
      }
      return result;
    },
  );

  const urls = normalizeObjectArray(contact.urls, `${label}.urls`, 20, (entry, itemLabel) => {
    assertAllowedKeys(entry, new Set(["url", "type"]), itemLabel);
    const url = readRequiredString(entry.url, `${itemLabel}.url`, 2048);
    validateHttpUrl(url, `${itemLabel}.url`);
    const type = readOptionalString(entry.type, `${itemLabel}.type`, 32);
    return { url, ...(type ? { type } : {}) };
  });

  let org: { company?: string; department?: string; title?: string } | undefined;
  if (contact.org !== undefined) {
    const orgObject = asObject(contact.org, `${label}.org`);
    assertAllowedKeys(orgObject, new Set(["company", "department", "title"]), `${label}.org`);
    const candidate: { company?: string; department?: string; title?: string } = {};
    copyOptionalString(candidate, "company", orgObject.company, `${label}.org.company`, 256);
    copyOptionalString(candidate, "department", orgObject.department, `${label}.org.department`, 256);
    copyOptionalString(candidate, "title", orgObject.title, `${label}.org.title`, 256);
    if (Object.keys(candidate).length === 0) {
      throw new RichMessagePayloadError(`${label}.org cannot be empty`);
    }
    org = candidate;
  }

  const birthday = readOptionalString(contact.birthday, `${label}.birthday`, 10);
  if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
    throw new RichMessagePayloadError(`${label}.birthday must use YYYY-MM-DD`);
  }

  return {
    name,
    ...(phones ? { phones } : {}),
    ...(emails ? { emails } : {}),
    ...(addresses ? { addresses } : {}),
    ...(urls ? { urls } : {}),
    ...(org ? { org } : {}),
    ...(birthday ? { birthday } : {}),
  };
}

function normalizeInteractive(payload: Record<string, unknown>): NormalizedInteractivePayload {
  const kind = readRequiredString(payload.kind, "INTERACTIVE payload 'kind'", 16).toUpperCase();

  if (kind === "BUTTON") {
    assertAllowedKeys(
      payload,
      new Set(["kind", "body", "headerText", "footerText", "buttons"]),
      "INTERACTIVE BUTTON payload",
    );
    const body = readRequiredString(payload.body, "INTERACTIVE payload 'body'", 1024);
    const headerText = readOptionalString(payload.headerText, "INTERACTIVE payload 'headerText'", 60);
    const footerText = readOptionalString(payload.footerText, "INTERACTIVE payload 'footerText'", 60);
    if (!Array.isArray(payload.buttons) || payload.buttons.length === 0 || payload.buttons.length > 3) {
      throw new RichMessagePayloadError("INTERACTIVE BUTTON payload requires 1 to 3 buttons");
    }

    const buttons = payload.buttons.map((item, index) => {
      const itemLabel = `INTERACTIVE payload buttons[${index}]`;
      const button = asObject(item, itemLabel);
      assertAllowedKeys(button, new Set(["id", "title"]), itemLabel);
      return {
        id: readRequiredString(button.id, `${itemLabel}.id`, 256),
        title: readRequiredString(button.title, `${itemLabel}.title`, 20),
      };
    });
    assertUnique(buttons.map((button) => button.id), "INTERACTIVE button ids");
    assertUnique(buttons.map((button) => button.title), "INTERACTIVE button titles");

    return {
      kind: "BUTTON",
      body,
      ...(headerText ? { headerText } : {}),
      ...(footerText ? { footerText } : {}),
      buttons,
    };
  }

  if (kind === "LIST") {
    assertAllowedKeys(
      payload,
      new Set(["kind", "body", "headerText", "footerText", "buttonText", "sections"]),
      "INTERACTIVE LIST payload",
    );
    const body = readRequiredString(payload.body, "INTERACTIVE payload 'body'", 1024);
    const headerText = readOptionalString(payload.headerText, "INTERACTIVE payload 'headerText'", 60);
    const footerText = readOptionalString(payload.footerText, "INTERACTIVE payload 'footerText'", 60);
    const buttonText = readRequiredString(payload.buttonText, "INTERACTIVE payload 'buttonText'", 20);

    if (!Array.isArray(payload.sections) || payload.sections.length === 0 || payload.sections.length > 10) {
      throw new RichMessagePayloadError("INTERACTIVE LIST payload requires 1 to 10 sections");
    }

    let totalRows = 0;
    const sections = payload.sections.map((item, sectionIndex) => {
      const sectionLabel = `INTERACTIVE payload sections[${sectionIndex}]`;
      const section = asObject(item, sectionLabel);
      assertAllowedKeys(section, new Set(["title", "rows"]), sectionLabel);
      const title = readOptionalString(section.title, `${sectionLabel}.title`, 24);

      if (!Array.isArray(section.rows) || section.rows.length === 0 || section.rows.length > 10) {
        throw new RichMessagePayloadError(`${sectionLabel}.rows must contain 1 to 10 rows`);
      }
      totalRows += section.rows.length;

      const rows = section.rows.map((rowInput, rowIndex) => {
        const rowLabel = `${sectionLabel}.rows[${rowIndex}]`;
        const row = asObject(rowInput, rowLabel);
        assertAllowedKeys(row, new Set(["id", "title", "description"]), rowLabel);
        const description = readOptionalString(row.description, `${rowLabel}.description`, 72);
        return {
          id: readRequiredString(row.id, `${rowLabel}.id`, 200),
          title: readRequiredString(row.title, `${rowLabel}.title`, 24),
          ...(description ? { description } : {}),
        };
      });

      return { ...(title ? { title } : {}), rows };
    });

    if (totalRows > 10) {
      throw new RichMessagePayloadError("INTERACTIVE LIST payload cannot contain more than 10 rows in total");
    }

    const allRows = sections.flatMap((section) => section.rows);
    assertUnique(allRows.map((row) => row.id), "INTERACTIVE list row ids");
    assertUnique(allRows.map((row) => row.title), "INTERACTIVE list row titles");

    return {
      kind: "LIST",
      body,
      ...(headerText ? { headerText } : {}),
      ...(footerText ? { footerText } : {}),
      buttonText,
      sections,
    };
  }

  throw new RichMessagePayloadError("INTERACTIVE payload 'kind' must be BUTTON or LIST");
}

function normalizeObjectArray<T>(
  value: unknown,
  label: string,
  maxItems: number,
  normalize: (entry: Record<string, unknown>, itemLabel: string) => T,
): T[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new RichMessagePayloadError(`${label} must be a non-empty array when provided`);
  }
  if (value.length > maxItems) {
    throw new RichMessagePayloadError(`${label} cannot contain more than ${maxItems} entries`);
  }
  return value.map((item, index) =>
    normalize(asObject(item, `${label}[${index}]`), `${label}[${index}]`),
  );
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RichMessagePayloadError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new RichMessagePayloadError(`${label} contains unsupported field '${key}'`);
    }
  }
}

function readRequiredString(value: unknown, label: string, maxLength: number): string {
  const normalized = readOptionalString(value, label, maxLength);
  if (!normalized) {
    throw new RichMessagePayloadError(`${label} is required`);
  }
  return normalized;
}

function readOptionalString(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new RichMessagePayloadError(`${label} must be a string when provided`);
  }
  const normalized = value.trim();
  if (!normalized) {
    throw new RichMessagePayloadError(`${label} cannot be blank`);
  }
  if (normalized.length > maxLength) {
    throw new RichMessagePayloadError(`${label} cannot exceed ${maxLength} characters`);
  }
  return normalized;
}

function readNumber(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RichMessagePayloadError(`${label} must be a finite number`);
  }
  if (value < min || value > max) {
    throw new RichMessagePayloadError(`${label} must be between ${min} and ${max}`);
  }
  return value;
}

function copyOptionalString(
  target: object,
  key: string,
  value: unknown,
  label: string,
  maxLength: number,
): void {
  const normalized = readOptionalString(value, label, maxLength);
  if (normalized) {
    (target as Record<string, unknown>)[key] = normalized;
  }
}

function validateHttpUrl(value: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new RichMessagePayloadError(`${label} must be an absolute HTTP(S) URL`);
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
    throw new RichMessagePayloadError(`${label} must be an absolute HTTP(S) URL`);
  }
  if (parsed.username || parsed.password) {
    throw new RichMessagePayloadError(`${label} cannot contain embedded credentials`);
  }
}

function assertUnique(values: string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new RichMessagePayloadError(`${label} must be unique`);
  }
}
