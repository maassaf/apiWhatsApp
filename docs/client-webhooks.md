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

## Event taxonomy

The initial contract reserves these event families:

- message lifecycle: received, submitted, sent, delivered, read and failed;
- conversation lifecycle: opened and resolved;
- campaign lifecycle: started, completed, cancelled and failed.

A subscription must select at least one supported event.

## Signing contract

Delivery uses HMAC-SHA256 over:

```text
<timestamp>.<raw-json-body>
```

The signature format is `v1=<hex-digest>`. Receivers should validate both the signature and an acceptable timestamp freshness window before processing an event.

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
- the configured processing lease must be longer than the HTTP timeout so a second replica cannot reclaim a still-active request;
- exhausted attempts become terminal failures and remain persisted for later operator inspection/redrive.

Operator inspection/redrive remains a separate slice under issue #106.
