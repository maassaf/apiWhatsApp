# API key network allowlists

Tenant API keys can optionally be restricted to trusted IPv4 or IPv6 source networks.

## Create a restricted key

```json
{
  "name": "crm-production",
  "scopes": ["messages:read", "messages:write"],
  "allowedCidrs": [
    "203.0.113.0/24",
    "2001:db8:1234::/48"
  ]
}
```

Exact addresses are accepted and normalized to host networks:

```text
203.0.113.10     -> 203.0.113.10/32
2001:db8::10     -> 2001:db8::10/128
```

An omitted or empty `allowedCidrs` array preserves the existing unrestricted behavior.

## Enforcement

The API authenticates the key first, then compares the transport client address with the persisted network policy. A mismatch fails with the same generic unauthorized response used for an inactive/invalid key, so the configured network boundary is not disclosed.

The guard uses Express `request.ip` and the socket peer address. It does not parse `X-Forwarded-For` itself. If a deployment needs proxy-aware client addresses, configure and validate the trusted reverse-proxy boundary at the application/infrastructure layer before enabling CIDR restrictions for those clients. Do not trust arbitrary public forwarded headers.

IPv4-mapped IPv6 peer addresses such as `::ffff:203.0.113.10` are normalized to IPv4 before evaluation.

## Delegation invariant

An unrestricted API key may create either unrestricted or restricted child keys, subject to the existing scope-subset rule.

A network-restricted API key may only create a child key with the same normalized network boundary. This deliberately prevents a delegated credential from broadening its network reach while retaining the current simple API-key model.

## Migration compatibility

Existing keys receive an empty `allowedCidrs` array and remain unrestricted. No current credential is locked out merely by applying the migration.

## Operational guidance

- Prefer narrow integration-specific networks rather than `0.0.0.0/0` or `::/0`.
- Keep API scopes minimal in addition to network restrictions; CIDR filtering is defense in depth, not a replacement for authorization.
- Rotate/revoke a key if a trusted network changes unexpectedly.
- Verify the observed client address in the real reverse-proxy topology before switching a production key from unrestricted to restricted.
