import { readFileSync } from "node:fs";
import { ApiScope } from "../src/auth/auth.constants.js";

describe("bootstrap tenant API scopes", () => {
  it("stays exactly aligned with the current ApiScope enum", () => {
    const source = readFileSync(
      new URL("../scripts/bootstrap-tenant.mjs", import.meta.url),
      "utf8",
    );
    const match = /scopes:\s*\[([\s\S]*?)\]\s*,/u.exec(source);
    expect(match).not.toBeNull();

    const configured = [
      ...(match?.[1].matchAll(/"([^"]+)"/gu) ?? []),
    ].map((entry) => entry[1]);

    expect(new Set(configured)).toEqual(new Set(Object.values(ApiScope)));
    expect(configured).toHaveLength(Object.values(ApiScope).length);
  });
});
