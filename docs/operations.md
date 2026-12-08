# Operations

Use `pnpm voxdock` from the source workspace. `--config FILE` defaults to `./voxdock.config.json`; relative file references and the data directory resolve relative to that configuration file. Commands print JSON where practical. Error output contains stable codes and never includes credential contents.

## Initialize and inspect

`pnpm voxdock init ./instance` requires a new directory. It creates `voxdock.config.json`, a random `control.token`, and `data/`. The token and configuration have mode `0600`; the directory has mode `0700`. Calling and both platforms start disabled. Initialization does not pair accounts, contact services, or make calls.

`pnpm voxdock doctor --config ./instance/voxdock.config.json` validates local configuration, Node 24, the control token, enabled credential file access and permissions, configured target environment values, and Telegram's FFmpeg executable. It never connects to a platform or paid API. Disabled platforms require no credentials. Native and Live readiness remain unverified until the adapters actually report readiness. Add `--online` to also query the running control API; this is an explicit network request.

Use the console or the shared `connection` CLI to pair an account and bind its receiving target; see [connection management](connection-management.md). Prepare the platform and backend credentials, then explicitly set `calling.enabled` to true for initial use. This saved preference may stay true while a channel or target is removed. Actual calls still require an enabled, bound target and a ready adapter; an unconfigured service remains not ready until setup is complete.

## Run and control

`pnpm voxdock serve --config ./instance/voxdock.config.json` opens the local SQLite store, recovers interrupted calls, initializes the runtime, and starts the authenticated HTTP service. Readiness comes from the runtime. Recovered requests are cancelled before dialing; calls with recorded external intent remain uncertain. Any recovered call persists a global pause until an operator reconciles and explicitly resumes.

A separate `data/process-lock.sqlite` transaction prevents another CLI service or offline mutation from taking ownership of the same data directory. A process crash releases the SQLite lock; there is no PID file to delete. Store all SQLite files on a local filesystem. Shutdown stops HTTP handling, closes the runtime, then closes the store. HTTP and runtime cleanup have finite deadlines; a timeout reports `shutdown_incomplete`.

- `pnpm voxdock status --config FILE` returns capabilities and current calls. Add a call ID after `status` to inspect that call.
- `pnpm voxdock targets --config FILE` lists active fixed target references.
- `pnpm voxdock pause --config FILE` persists a pause through the control API. Existing calls continue until explicitly ended.
- `pnpm voxdock end CALL_ID --config FILE` requests termination. An accepted request is not proof that the platform has ended the call.

An outbound request requires every identifier and a fixed expiry:

```sh
pnpm voxdock call --config ./instance/voxdock.config.json \
  --target owner-telegram --context-ref example-42 \
  --correlation-ref delivery:example-42 --key delivery-example-42 \
  --expires-at YOUR_UTC_ISO_EXPIRY
```

Use an actual future UTC expiry within your configured request TTL. If the outcome is unknown, retry the exact original key and body. Do not generate a fresh key or expiry to retry the same notification. The service checks calling permission, target binding and adapter readiness before any fresh request proceeds.

## Manage agent credentials

`pnpm voxdock agent list --config FILE` lists credential metadata. Create with `agent create --name NAME --target ID[,ID] [--allow-end] --out NEW_FILE`; rotate with `agent rotate ID --out NEW_FILE`; revoke with `agent revoke ID`. Include `--config FILE` in each command. Creation and rotation write the token to a new private file and never print it. They are online administrator operations, subject to remote-management restrictions. Revocation/rotation affect subsequent requests, not the lifetime of an active call. [Agent integration](agent-integration.md) covers permissions, lost issuance responses, MCP registration and restarting clients after rotation.

## Reconcile and resume

Stop the service before local mutation commands. Verify the external platform has actually ended an uncertain call, then run `pnpm voxdock reconcile CALL_ID --confirm-ended --config FILE`. This records `operator_confirmed_ended` and keeps calling paused. It does not contact the platform or settle unknown usage to zero.

`pnpm voxdock resume --config FILE` clears the persisted pause only if configuration enables calling and no active or uncertain calls remain. Restart the service afterward. A configuration-level pause cannot be bypassed by this command.

## Export and retain records

`pnpm voxdock audit export --call CALL_ID --format json --out ./record.json --config FILE` reads an authorized record from the running service. Use `--format html` for a local readable export. Add `--redact` with either format for an allowlisted summary: call states, revisions, timestamps, readiness, numeric usage, record counts and transcript availability. Redacted exports are marked `redacted: true` and omit transcript text, result summaries, evidence URLs, identities, references and unrecognized fields. Without this flag the export remains a private full record. Output files must be new and use mode `0600`. HTML escapes transcript and result text and contains no executable scripts. Exports can contain private conversation content; they are not automatically published or automatically removed with the source records.

`pnpm voxdock cleanup --config FILE` applies configured retention to the local store while the service is stopped. Transcript expiry includes copies in delegation fragments. Result summaries expire for terminal records. Minimal call and command identities remain to prevent replay; uncertain calls retain the state needed for reconciliation. Consistent SQLite backups and downstream recipients have separate retention requirements.

## Local control-service smoke

Run `node --import tsx scripts/smoke-control.mts` with Node 24 after installing the locked workspace dependencies. It creates a temporary private instance, runs the executable CLI, starts and restarts the actual disabled-channel runtime on a free loopback port, and checks authentication, exclusive process ownership, pause and clean shutdown. The script removes its temporary data, prints no token values, and passes no platform or Live credentials to child processes. It requires local socket binding permission and never calls a platform or paid API.

## Daily lead calling (Railway deployment)

`scripts/railway-start.mjs` also runs `scripts/lead-caller.mjs`, restarting it if it stops. It reads `/data/lead-caller.json` every minute; with no file it does nothing. The file lists the accounts (name, URL path, token file), the daily windows in the given time zone (for example `[["10:00","12:00"],["13:00","17:30"]]`) and the rest between calls (`rest_seconds`, default 240 to 480). Inside a window each account calls its next lead that is still `new` and never tried, one at a time, and updates the lead afterwards. A lead is called once; an unclear result is never redialled. Results are appended to the `log` file (default `/data/campaign/dialer-log.jsonl`). Delete or edit the file to stop or change the schedule; no restart is needed.
