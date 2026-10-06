import {
  equalNetworkBoundary,
  isAddressAllowed,
  NetworkAllowlistError,
  normalizeAllowedCidrs,
  normalizeClientAddress,
} from "../src/auth/network-allowlist.util.js";

describe("network allowlist utilities", () => {
  it("normalizes exact IPv4 and IPv6 addresses to host CIDRs", () => {
    expect(
      normalizeAllowedCidrs([
        "203.0.113.10",
        "2001:db8::10",
        "203.0.113.10/32",
      ]),
    ).toEqual(["2001:db8::10/128", "203.0.113.10/32"]);
  });

  it("accepts clients inside allowed IPv4 and IPv6 networks", () => {
    expect(isAddressAllowed("203.0.113.25", ["203.0.113.0/24"])).toBe(true);
    expect(isAddressAllowed("2001:db8:1234::99", ["2001:db8:1234::/48"])).toBe(true);
  });

  it("rejects clients outside the configured networks", () => {
    expect(isAddressAllowed("198.51.100.10", ["203.0.113.0/24"])).toBe(false);
    expect(isAddressAllowed("2001:db8:ffff::1", ["2001:db8:1234::/48"])).toBe(false);
  });

  it("treats IPv4-mapped IPv6 peers as IPv4 addresses", () => {
    expect(normalizeClientAddress("::ffff:203.0.113.25")).toBe("203.0.113.25");
    expect(isAddressAllowed("::ffff:203.0.113.25", ["203.0.113.0/24"])).toBe(true);
  });

  it("keeps an empty allowlist unrestricted", () => {
    expect(isAddressAllowed(undefined, [])).toBe(true);
    expect(isAddressAllowed("not-an-ip", [])).toBe(true);
  });

  it("fails closed when a restricted key has no usable client address", () => {
    expect(isAddressAllowed(undefined, ["203.0.113.0/24"])).toBe(false);
    expect(isAddressAllowed("not-an-ip", ["203.0.113.0/24"])).toBe(false);
  });

  it("rejects invalid networks and prefixes before persistence", () => {
    expect(() => normalizeAllowedCidrs(["203.0.113.0/99"])).toThrow(NetworkAllowlistError);
    expect(() => normalizeAllowedCidrs(["not-a-network"])).toThrow(NetworkAllowlistError);
    expect(() => normalizeAllowedCidrs(["2001:db8::/129"])).toThrow(NetworkAllowlistError);
  });

  it("compares normalized delegated network boundaries", () => {
    expect(
      equalNetworkBoundary(
        ["203.0.113.10", "2001:db8::10"],
        ["2001:db8::10/128", "203.0.113.10/32"],
      ),
    ).toBe(true);
    expect(equalNetworkBoundary(["203.0.113.0/24"], ["203.0.113.0/25"])).toBe(false);
  });
});
