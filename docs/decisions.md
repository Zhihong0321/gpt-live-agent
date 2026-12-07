# Engineering decisions

Current architecture choices and their operating consequences. Platform validation boundaries are listed in [known limitations](limitations.md).

| Decision | Reason and consequence |
| --- | --- |
| One operator/backend and one active call | A single durable admission ledger keeps call identity, uncertain outcomes and resource limits explicit. No multitenant or distributed-worker claim. |
| TypeScript/Node 24, source execution with tsx | Control, runtime and adapter boundaries share types. `tsc --noEmit` checks source; it does not create a deployable JavaScript bundle. |
| SQLite on a local filesystem | State changes and event outbox share transactions. Run one bridge writer; preserve WAL consistency during backup. |
| Same-origin React/Vite console using Mantine | Reuse existing UI primitives and charts; Fastify owns metrics, filtering, authentication and controls. CLI and browser invoke shared backend services. Managed application configuration and pairing share a serialized backend lifecycle; infrastructure remains deployment-owned. |
| Separate web password and revocable cookie sessions | The browser never stores the broad control bearer token. Exact-origin and CSRF checks protect management mutations. Credential rotation revokes sessions; one administrator account, with no multi-user permission claim. |
| Local stdio MCP over the existing HTTPS API | Reuse call admission and status semantics without exposing another server port. Fixed target scopes and stable agent identities restrict calls and preserve ownership across token rotation; the business backend still owns context and execution. |
| Revisioned managed configuration and serialized pairing | Compare-and-swap prevents stale saves. Idle-only runtime replacement pauses calls and retains the prior committed settings on failure; uncertain shutdown blocks overlap. Browser and CLI share the service. |
| Private bootstrap and local account recovery | Initial generated credentials stay in the data directory. Existing hash installations retain their password; offline recovery requires a stopped service. Remote management gates both cookie and bearer configuration routes. |
| Backend conversation projection | Join contiguous source text deltas for readable audit display while retaining raw fragments and partial markers. A new context revision alone is not an utterance boundary. |
| Durable call facts with evidence-only historical migration | Event retention must not turn known connections into missing data, nor should current configuration invent a historical platform. Original control schemas and command identities remain stable. |
| Primary GPT-Live-1 WebSocket with one delegation mode | Client mode delegates execution to the external backend; Responses mode uses OpenAI-managed model execution with optional web search. Business permissions remain the backend’s responsibility. Live audio is continuous; Realtime commit/voice-turn commands are not substituted. |
| teleproto plus NTgCalls | The deprecated GramJS package directs users toward teleproto. NTgCalls supplies native media; its published prerelease ABI requires explicit byte conversion verified by account-free checks. |
| Separate WaCalls process and small PCM patch | Reuse the pinned upstream protocol core. Authenticate call-bound media while keeping the upstream REST interface private. This is not an upstream-provided PCM WebSocket API. |
| Persistent FFmpeg resampling | Use an existing audio implementation for Telegram 48↔24 kHz conversion. Bound streams and cleanup; avoid custom interpolation or spawning a process per frame. |
| No automatic reconnect/redial to recover a call | A missing acknowledgment can hide a completed external side effect. Keep uncertain identity and reconcile instead of creating a duplicate call. |
| Auto-close of stale uncertain calls (2026-12-07) | A single `platform_worker_failed` call froze an account for the rest of the day, twice in one week. Once an uncertain call is older than ring timeout + longest call + 2 minutes, the runtime records it as `ended` with reason `auto_closed_unconfirmed` (still marked `had_uncertain_state`), reconnects its link, and the fresh link only reports ready after its own check that the platform holds no call. The lead is never redialled. |
| Source distribution and operator-local builds | Platform interoperability and restore/endurance validation remain limited. Original-code MIT licensing is distinct from native dependency redistribution. |

## Packaging provenance

The bridge Dockerfile pins Node `24.21.0-bookworm-slim`, pnpm `10.17.1` and Debian FFmpeg `7:5.1.9-0+deb12u1`. The [official Node image inventory](https://github.com/docker-library/official-images/blob/master/library/node) and [Debian FFmpeg package](https://packages.debian.org/bookworm/ffmpeg) describe those package sources. The optional sidecar builds WaCalls source revision `edeb31f0427aba896639db503153b777a405eccf` plus this repository's patch, using Go 1.26.4 and its locked JavaScript client dependencies. Base image digests and all OS dependency revisions are not a frozen release manifest. A package version pin can fail when a distribution repository retires that version; update it through a reviewed dependency change and rerun image validation.

Local image builds include the service, native binding and streaming resampler. A successful build does not establish real calling or a redistribution license inventory; see [known limitations](limitations.md) and [third-party notices](../THIRD_PARTY_NOTICES.md).
