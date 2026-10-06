# Client webhooks

Client webhooks provide the tenant control plane for future outbound event delivery to CRM, ERP, helpdesk and other integration endpoints.

## Security model

- Production endpoint URLs must use HTTPS.
- Embedded URL credentials, fragments, localhost/.local targets and literal private/reserved IP addresses are rejected.
- DNS resolution and IP pinning are part of the delivery slice, not the subscription CRUD slice.
- Every endpoint receives an independent signing secret.
- Signing secrets are returned only when an endpoint is created or explicitly rotated.
- Stored signing secrets are encrypted with AES-256-GCM.
- Audit rows contain endpoint metadata but never the signing secret or encrypted secret fields.

Configure a dedicated 32-byte base64 master key before creating or rotating endpoints:

```bash
openssl rand -base64 32
```

Store the resulting value as `CLIENT_WEBHOOK_SECRET_ENCRYPTION_KEY` in the deployment secret store. Do not commit it to the repository.

## API scopes

- `client_webhooks:read` — list and inspect tenant webhook subscriptions.
- `client_webhooks:write` — create, update/deactivate and rotate signing secrets.

Existing API keys do not automatically receive newly introduced scopes. Provision or rotate a key with the minimum required scopes.

Endpoint capacity has two independent tenant bounds:

- `CLIENT_WEBHOOK_MAX_ACTIVE_ENDPOINTS_PER_TENANT` — default 25, accepted range 1–100. This bounds live event fanout. Creation and inactive-to-active reactivation are serialized per tenant so concurrent requests cannot race above it.
- `CLIENT_WEBHOOK_MAX_ENDPOINTS_PER_TENANT` — default 100, accepted range 1–1000. This bounds total stored endpoint configurations, including inactive rows, preventing unbounded control-plane/database growth.

The active cap must not exceed the total cap. Both checks use the same tenant-scoped transaction advisory lock during creation.

## Event taxonomy

The initial contract reserves these event families:

- message lifecycle: received, submitted, sent, delivered, read and failed;
- conversation lifecycle: opened and resolved;
- campaign lifecycle: started, completed, cancelled and failed.

A subscription must select at least one supported event.

Every delivered event uses an explicit schema version:

```json
{
  "version": 1,
  "id": "stable source event key",
  "type": "message.delivered",
  "createdAt": "2026-10-06T00:15:00.000Z",
  "data": {}
}
```

Receivers should branch on `version` before interpreting `data`. This is independent from the `v1=` HMAC signature-format prefix.

Conversation lifecycle events use a persisted `lifecycleRevision` to make transitions idempotent. Initial creation emits `conversation.opened` at revision 1. Resolving a conversation increments the revision and emits `conversation.resolved`; reopening a resolved conversation increments it again and emits `conversation.opened`. Repeated inbound/outbound activity while the conversation remains active does not emit another opened event.

Message status lifecycle events are emitted only when the persisted message state actually advances. Repeated provider notifications for the already-current SENT, DELIVERED, READ, or FAILED state remain in provider status audit history but do not create another client-webhook lifecycle event.

Campaign lifecycle events are emitted only when the durable campaign state transition succeeds. `campaign.started` is emitted once when a campaign first becomes RUNNING, whether immediately, by scheduled promotion, or by first resume. `campaign.completed`, `campaign.cancelled`, and `campaign.failed` use stable logical source-event keys so a repeated operation cannot create a second logical event. Pause/resume after a campaign has already started does not emit another started event.

## Signing contract

Delivery uses HMAC-SHA256 over:

```text
<timestamp>.<raw-json-body>
```

The signature format is `v1=<hex-digest>`. Receivers should validate both the signature and an acceptable timestamp freshness window before processing an event.

## Rotation-safe signing generations

Each endpoint has a monotonically increasing internal signing-secret generation. A durable `ClientWebhookDelivery` snapshots that generation when fanout occurs.

Rotation semantics:

- rotation is serialized per endpoint inside the database transaction;
- the previous encrypted generation is archived before the endpoint switches to the new generation;
- plaintext is returned only for the newly generated secret in the rotation response;
- deliveries created before rotation continue to use the generation they captured;
- deliveries created after rotation use the new endpoint generation;
- retries and explicit redrive preserve the original captured generation;
- if the captured generation cannot be resolved, delivery fails closed before any network request;
- retired generations remain encrypted at rest and are never returned by list/detail, delivery, audit, metrics, or health APIs;
- deleting the endpoint cascades its retired encrypted generations.

This prevents a queued event from silently changing signing keys because an operator rotated the endpoint secret after the event was durably created.

## Delivery worker

The worker claims durable deliveries with PostgreSQL `FOR UPDATE SKIP LOCKED` leases so multiple worker replicas can process concurrently without intentionally claiming the same row.

Each POST includes:

```text
Content-Type: application/json
User-Agent: apiWhatsApp/<version>
X-ApiWhatsApp-Webhook-Id: <delivery UUID>
X-ApiWhatsApp-Webhook-Event: <event type>
X-ApiWhatsApp-Webhook-Timestamp: <unix seconds>
X-ApiWhatsApp-Webhook-Signature: v1=<hex HMAC-SHA256>
```

The signature is computed over the exact body sent on the wire:

```text
<timestamp>.<raw-json-body>
```

Delivery policy:

- any 2xx response marks the delivery successful;
- HTTP 408, 425, 429 and 5xx are retried;
- DNS/network failures marked retryable by the pinned HTTP transport are retried;
- redirects, other 4xx responses, blocked/private destinations and inactive/missing endpoints fail terminally;
- retries use bounded exponential backoff with deterministic jitter;
- `CLIENT_WEBHOOK_HTTP_TIMEOUT_MS` is the total DNS + pinned connection/request budget; the configured processing lease must be longer than that total budget so a second replica cannot reclaim a still-active attempt;
- exhausted attempts become terminal failures and remain persisted for later operator inspection/redrive;
- outcome persistence is claim-authoritative: a worker updates the durable row only while the stored attempt number and lease still match the claim it received. A stale worker that lost its lease cannot overwrite newer state; when immutable attempt evidence is enabled it also cannot append a misleading authoritative outcome;
- remote delivery remains at-least-once. A process pause after the receiver accepts an HTTP request but before PostgreSQL commits can still cause a later retry, so receivers should deduplicate on `X-ApiWhatsApp-Webhook-Id`.

## Endpoint health evidence

Endpoint health is derived from durable delivery rows instead of stored as a second mutable state machine:

```text
GET /api/v1/client-webhooks/{endpointId}/health
Required scope: client_webhooks:read
```

The response contains bounded delivery counters, last success/failure timestamps, recent terminal failures, and one derived state:

- `INACTIVE` — subscription disabled;
- `NO_EVIDENCE` — active but no successful or terminal delivery outcome has completed yet, including when deliveries are still pending or retrying;
- `HEALTHY` — the latest completed outcome is a successful delivery;
- `DEGRADED` — the latest completed outcome is a terminal failure; it remains degraded until a later successful delivery. The separate `failed24h` counter reports recency and may return to zero without changing that unrecovered state.

Health evidence never returns signing secrets, encrypted secret fields, raw webhook payloads, response bodies, or dynamic request headers. Customer endpoint health does not participate in global application readiness: `/api/health/ready` remains an infrastructure probe for dependencies controlled by apiWhatsApp.

## Delivery operations

Tenant operators can inspect delivery metadata without exposing signing secrets or raw webhook payloads:

```text
GET /api/v1/client-webhook-deliveries
Required scope: client_webhooks:read
```

Supported filters are bounded to delivery state, endpoint, event type, cursor and page size. States are `PENDING`, `PROCESSING`, `DELIVERED`, and `FAILED`.

Every outbound attempt also produces immutable evidence:

```text
GET /api/v1/client-webhook-deliveries/{deliveryId}/attempts
Required scope: client_webhooks:read
```

Attempt evidence records the redrive cycle, attempt number, outcome (`SUCCESS`, `RETRY_SCHEDULED`, `FAILED_TERMINAL`, or `SUPERSEDED`), timestamps, duration, HTTP status when available, and a bounded error summary. `SUPERSEDED` means the HTTP attempt really occurred but the worker lost lease ownership before outcome persistence; it never changes the durable delivery state and is not treated as success or terminal failure by endpoint health. It never stores the raw webhook payload, response body, request headers, endpoint secret, or encrypted secret fields. History is retained across redrive operations; redrive starts a new cycle instead of deleting prior evidence. Pages are newest-first, bounded to 100 rows, and return `nextCursor` so older evidence remains reachable after many retry/redrive cycles. Attempt cursors are validated against the authenticated tenant and requested delivery.

Terminal failures can be explicitly redriven:

```text
POST /api/v1/client-webhook-deliveries/{deliveryId}/redrive
Required scope: client_webhooks:write
```

For terminal failures that predate the immutable attempt ledger, redrive first materializes one deduplicated `FAILED_TERMINAL` evidence row from the persisted failure metadata inside the same transaction. This preserves historical health/operations evidence without requiring a bulk backfill.

Redrive is accepted only for a tenant-owned terminally failed row. It atomically clears terminal/retry state, resets the operational attempt count, increments the durable redrive cycle, preserves the captured signing-secret generation, and makes the row immediately claimable again. Concurrent or stale redrive attempts fail with a conflict rather than silently widening state. The mutation is audited with endpoint/event/previous-attempt metadata only; raw payload and signing material are never copied into audit rows.

Tenant-wide operational evidence is also included in `GET /api/v1/operations/snapshot` under `clientWebhooks`: endpoint counts, pending/due/leased/delivered/failed delivery counts, error count, oldest pending age, last success/failure timestamps, and the number of endpoints with terminal failures in the previous 24 hours.
