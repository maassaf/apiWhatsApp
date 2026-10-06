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

Campaign lifecycle events are emitted only when the durable campaign state transition succeeds. `campaign.started` is emitted once when a campaign first becomes RUNNING, whether immediately, by scheduled promotion, or by first resume. `campaign.completed`, `campaign.cancelled`, and `campaign.failed` use stable logical source-event keys so a repeated operation cannot create a second logical event. Pause/resume after a campaign has already started does not emit another started event.

## Signing contract

Delivery uses HMAC-SHA256 over:

```text
<timestamp>.<raw-json-body>
```

The signature format is `v1=<hex-digest>`. Receivers should validate both the signature and an acceptable timestamp freshness window before processing an event.

Durable delivery, DNS pinning, retries and operator redrive are implemented in later slices under issue #106.
