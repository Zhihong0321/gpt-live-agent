# Control and integration API

The `/v1/*` service requires bearer authentication. The administrator control token provides operator access; scoped agent tokens permit only the limited call operations below; `/healthz` is public. Keep the control API on a trusted private network or behind your authenticated HTTPS deployment. The optional [operator console](console.md) serves public login assets at `/console/` and uses separate authenticated cookie sessions at `/admin/v1/*`. Initial console credentials are generated into a private bootstrap file; managed credentials remain private. Call requests select configured target references and cannot supply recipients or backend URLs.

| Endpoint | Purpose |
| --- | --- |
| `GET /v1/capabilities`, `/v1/targets` | Configuration and adapter readiness |
| `POST /v1/calls` | Admit a call; requires an `Idempotency-Key` and a fixed expiry |
| `GET /v1/calls`, `/v1/calls/:call_id` | Inspect call states |
| `POST /v1/calls/:call_id/end` | Request termination; inspect subsequent state |
| `POST /v1/control/pause` | Persist a pause for new calls |
| `POST /v1/control/resume` | Resume only when enabled, idle and ready; unresolved calls remain blocked |
| `/v1/console/*` | Dashboard, records, managed settings and pairing; same backend as browser routes, with bearer authentication; see [console API](console.md#api-and-cli-parity) |
| `GET /v1/events?after=0&limit=100` | Read ordered durable events |
| `GET /v1/calls/:call_id/record` | Call, transcript availability, delegation/result records and usage |
| `POST /v1/calls/:call_id/delegations/:delegation_id/results` | Deliver a correlated asynchronous backend result |
| `GET /v1/openapi.json` | Export the running control API definition |

The authenticated running API exposes OpenAPI. `pnpm schemas` exports the configuration and shared contract JSON Schemas to `dist/schemas`; the local-build image includes them at `/app/dist/schemas`. Schemas describe syntax. Configuration cross-field invariants, known targets, valid timestamps, revisions and state transitions are also checked by the application.

Retry the original call command with the same idempotency key and identical body after an unknown HTTP outcome. Reusing a key with different content conflicts. A call accepted by HTTP has not necessarily dialed or connected.

An uncertain call requires reconciliation. An end request cannot erase that state when the runtime lacks an active call coordinator; it returns `409 reconciliation_required` and leaves the call visible for review.

Backend results include both `context_revision` (the source conversation snapshot) and `revision` (the business result sequence). An old-context result may be recorded without being spoken. `playback_status:eligible` is a routing decision, not evidence of playback or an external action. Result retries reuse the original `result_id`; the bridge does not repeat speech on a duplicate result.

See [backend integration](backend.md), [runtime](runtime.md) and [recovery](state-and-recovery.md) for the corresponding behavior. API tokens, audit exports and transcripts are private operator data.

## Scoped agent access

[Agent credentials](agent-integration.md) allow `GET /v1/capabilities`, scoped `GET /v1/targets`, `POST /v1/calls`, and reads of calls created by the same agent identity. `POST /v1/calls/:call_id/end` additionally requires `can_end_calls`. Target permissions apply to creation and later call reads/termination. Other agents’ calls, operator calls and inbound calls are unavailable to scoped agents. They cannot access call listings, records, transcripts, events, result callbacks or administrator routes. Capabilities include `server_time` and `max_request_ttl_seconds`.

Credential management uses `GET/POST /v1/console/agents` and `POST /v1/console/agents/:id/rotate` or `/revoke`, with equivalent `/admin/v1` browser routes. Only administrators may use them, under the existing remote-management gate. Creation/rotation return a one-time token; lists contain metadata only. See the [exact request shapes and CLI lifecycle](agent-integration.md#credential-management-api).

## Managed settings and connections

Both `/admin/v1` (cookie plus Origin/CSRF for mutations) and `/v1/console` (bearer) expose `GET/PUT /settings/configuration` and the connection-flow routes. The managed configuration PUT requires `{ expected_revision, settings, secrets? }`; GET returns `{ revision, settings, credentials, deployment, applying }`. Secret values are never returned. Application fields and fixed targets are editable; timezone, WhatsApp endpoint and other deployment fields remain deployment-owned.

`GET /settings/options` on both prefixes returns voice/language choices, delegation modes, Responses models, reasoning efforts, service tiers, verbosities and tool choices, with flags for supported custom voice/language/model values. Each choice has a `value` and display `label`. This backend-owned catalog is also available through `voxdock settings options`. It contains suggestions, preserves custom configuration values, makes no provider request, and follows the same authentication, no-store and remote-management rules as other settings routes.

`settings.live` includes voice instructions, a greeting toggle, an optional custom voice resource, and `delegation: client | responses`. Managed Responses settings include the model, separate instructions, reasoning effort, output cap, service tier, verbosity, web search, tool choice and parallel tool use. Client mode keeps execution in the external backend. Responses mode uses the provider directly while retaining the backend context/event contract. See [configuration](configuration.md) for defaults, field boundaries and complete update examples. Managed response results enter the call audit automatically; the external result-callback API remains for client-managed work.

Revision conflicts, active/uncertain calls and concurrent management return 409. Validation/missing credentials return 400. Apply temporarily stops admission and replaces the runtime only while idle; successful changes or confirmed rollback restore availability automatically while preserving explicit maintenance pauses. Failure retains the previous committed revision. Uncertain cleanup persists a recovery pause and blocks further replacement.

Connection flows report `starting`, `code_required`, `password_required`, `qr_required`, `connected`, `cancelled`, `expired` or `failed`. A QR is ephemeral and appears only in `qr_required`. The server chooses the configured platform account and upstream service; clients cannot supply arbitrary service URLs. Calls are never fabricated to test pairing. WhatsApp requires the matching controlled sidecar patches. Each platform has a separate receiving-account flow that exposes waiting/candidate/completed/cancelled/expired/failed, a bounded expiry and an opaque candidate ID. Confirm commits only the provider-observed identity after explicit operator review. Telegram profiles contain `user_id`, `display_name` and optional `username`/`phone`; native access hashes never appear in responses. The [console API](console.md#api-and-cli-parity) lists both browser and bearer routes, with CLI equivalents.

`POST /connections/telegram/qr {}` starts Telegram QR authorization using saved API ID/hash. Poll the shared flow endpoint for `qr` and `qr_expires_at`; the SDK renews individual tokens within the fixed flow deadline. Two-step verification uses the existing `/password` route. CLI: `voxdock connection connect --channel telegram --method qr`. `POST /connections/telegram/target-pairings { method: "message" | "call" }` and its status/confirm/cancel routes verify the receiving account; CLI: `voxdock target-pair start --channel telegram --method message`. Both use exclusive backend management ownership and the same authentication as settings.

`POST /connections/flows/:id/refresh {}` refreshes an active WhatsApp QR flow on either administrator prefix. It returns the same flow ID and a renewed challenge deadline; poll for the new QR. The optional `qr_expires_at` is the individual code's expiry. Refresh keeps the management lease, preserves a successfully linked account, and cannot select an upstream session or recipient. CLI: `voxdock connection refresh --flow ID`.

Disabling remote management applies to Settings/Connections/account paths for cookie and bearer clients alike. Calls, audit views and normal call controls remain available. Trusted proxy configuration and offline account recovery are described in [console setup](console.md#enable-the-console).

`POST /connections/whatsapp/unlink {}` on either administrator prefix disables the channel/recipient bindings before confirmed server-device logout. It returns `{ unlinked: true }`, retains call history and stable target identities, and requires fresh QR plus recipient verification for reuse. On an unknown provider outcome, the disabled configuration remains committed and calling stays paused; this irreversible sign-out is not rolled back as if no external action occurred. `disconnect` continues to retain the paired device.

## Website visitor calls

`POST /v1/visitor-calls` (operator token only; scoped agent credentials are refused) places one WhatsApp call to a number a website visitor typed. It needs `visitor_calls` in the configuration and a paired WhatsApp session with a configured target, whose session it reuses. Body: `request_ref` (idempotency reference), `phone` (E.164, `+60123456789`), and at least one of `name` or `company`. Optional `language` (for example a lead's `suggested_language`): `zh`/Chinese calls in Chinese; **any other language, Malay included, is called in English** (the agent speaks Chinese or English); leaving it out keeps the agent's normal behaviour. The call is told the language in its briefing and in its opening instruction; the agent's script text is not changed. Returns `202` with the call status.

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `name_or_company_required`, `invalid_phone`, `invalid_request` | The request is not acceptable. |
| 409 | `busy` | Another call is in progress; only one runs at a time. |
| 429 | `phone_limit` | That number already received `max_per_number_per_day` calls in 24 hours. |
| 503 | `calling_disabled` | Calling or the feature is off, or WhatsApp is not ready. |

The visitor's number is bound to that single call and is never a reusable target. The agent is briefed with the typed name and company as data. A number WhatsApp refuses ends the call as `dial_rejected` without failing the channel; an unknown dial outcome is `uncertain` and is never retried automatically.

## Leads

Leads are people to call later. They belong to one user: each user's bridge keeps its own leads (`/u/<user>/v1/leads` with that user's control token through the front router; `/v1/leads` is the main user). Operator token only; scoped agent credentials get `403`. **Storing a lead never places a call.**

`POST /v1/leads` takes one lead object, an array of leads, or `{ "leads": [...] }` (body up to 2 MB). Every field is optional:

| Field | Meaning |
| --- | --- |
| `name`, `company`, `suggested_language`, `address`, `email` | Lead details, kept as text. |
| `mobile_number` | Kept exactly as sent; also read into `mobile_e164` (`+60123456789`). Spaces, dashes, brackets, `00` and `60` prefixes are accepted; a local `0…` number gets `+60` and that is labeled. |
| `call_script` | Text the voice agent uses for this lead's call (up to 20,000 characters). Empty means the normal agent prompt. |
| `status` | One of `new` (default), `queued`, `calling`, `called`, `no_answer`, `callback`, `interested`, `not_interested`, `do_not_call`, `failed`. |
| `attempts`, `max_attempts` | Call tries made so far (default 0) and allowed (default 3). |
| `external_ref` | The sender's own id. Posting the same `external_ref` again returns the stored lead (`existing`), not a copy. |
| `source`, `notes` | Free text. |

**A lead is never refused for its content.** A wrong field is kept as sent, corrected, or (at most) that one value is replaced by its default, and each problem is written in the lead's `problems` list, for example `mobile_number had no country code; Malaysia (+60) was assumed`, `email does not look like an email address; kept as sent`, `status "hot" is not a known status; set to new`, `no mobile_number; this lead cannot be called until one is added`. Text longer than its limit is cut and labeled. Unknown fields are kept in `extra`. A lead with the same `mobile_e164` as an earlier lead is stored with `duplicate_of` set to the earlier lead and a problem label.

Returns `201` (or `200` when every lead was an existing `external_ref`) with `{ leads: Lead[], created, existing }`. Each stored lead also has `lead_id`, `mobile_e164`, `last_attempt_at`, `next_attempt_at`, `last_call_id`, `last_outcome`, `duplicate_of`, `extra`, `problems`, `created_at` and `updated_at`.

```bash
curl -X POST https://<host>/v1/leads -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"external_ref":"crm-1","name":"Ali","company":"ACME","suggested_language":"ms","address":"KL","mobile_number":"012-345 6789","email":"ali@example.com","call_script":"Offer the solar audit."}'
```

`GET /v1/leads?status=&limit=&before=` lists leads newest first (`limit` 1–500, default 100; pass `next_before` from the previous page as `before`). `GET /v1/leads/:lead_id` returns one lead or `404 lead_not_found`.

`PATCH /v1/leads/:lead_id` changes only the fields sent and returns the lead after the change (`404 lead_not_found` when there is none). It takes the same fields as `POST`, plus the calling record: `last_attempt_at`, `next_attempt_at`, `last_call_id`, `last_outcome`. `null` clears a field. Nothing is refused: a value that cannot be used keeps the lead's old value and the reason is added to `problems` (for example `status "hot" is not a known status; kept new`, `external_ref is already used by another lead; kept the old one`). `lead_id`, `created_at`, `updated_at`, `problems`, `duplicate_of` and `mobile_e164` are set by VoxDock and ignored if sent; changing `mobile_number` re-reads `mobile_e164` and `duplicate_of`. An empty body changes nothing. Example, after a call that rang out:

```bash
curl -X PATCH https://<host>/v1/leads/$LEAD_ID -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"status":"no_answer","attempts":1,"last_call_id":"<call_id>","last_outcome":"ring_timeout","last_attempt_at":"2026-12-02T08:05:00Z"}'
```

`DELETE /v1/leads/:lead_id` deletes one lead and returns it as it was. A request that sends `Content-Type: application/json` with an empty body (common from scripts) is treated as having no body.

`DELETE /v1/leads/:lead_id` deletes that one lead for good and returns `{ deleted: true, lead }` with the lead as it was, or `404 lead_not_found`. It cannot be undone. Other leads whose `duplicate_of` named it keep that id.

The table is created with `CREATE TABLE IF NOT EXISTS` in the existing schema; the database `user_version` stays at 2 so an older build can still open the same data folder.
