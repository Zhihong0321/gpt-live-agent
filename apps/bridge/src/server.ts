import { registerAgentRoutes } from './agent-routes.js';
import { callLinkPage, readCallLinkToken, type CallLead } from './call-link.js';
import { registerScriptsPage } from './scripts-page.js';
import { registerUserMcp } from './user-mcp.js';
import { registerKeysAdmin } from './keys-admin.js';
import { isMainData, poolFileFor } from './elevenlabs-pool.js';
import type { AgentCredentials } from './agent-credentials.js';
import type { AgentCredential } from '@voxdock/contracts';
import type { FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply } from 'fastify';
import { registerConsole, type ConsoleOptions } from './console-auth.js';
import { registerConsoleRoutes } from './console-routes.js';
import { createConsoleService } from './console-service.js';
import { enforceConsoleManagementAccess } from './console-network.js';
import type { RuntimeManager } from './runtime-manager.js';
import type { ConnectionService } from './connection-service.js';
import type { TelegramPairingService } from './telegram-pairing-service.js';
import type { TargetPairingService } from './target-pairing-service.js';
import swagger from '@fastify/swagger';
import { Type } from '@sinclair/typebox';
import {
  CallRequestSchema, CallStatusSchema, DelegationResultSchema, RefSchema,
  type CallRequest, type CallStatus, type Channel, type DelegationResult,
} from '@voxdock/contracts';
import type { BridgeConfig } from '@voxdock/config';
import { CallStore, DomainError, leadItems } from '@voxdock/core';

export interface BridgeServerOptions {
  agents?: AgentCredentials;
  config: BridgeConfig;
  console?: ConsoleOptions;
  store: CallStore;
  controlToken: string;
  /** The user's data folder; enables the user MCP at /mcp together with a console account. */
  dataDirectory?: string;
  mode?: 'native' | 'simulation';
  readyChannels?: ReadonlySet<Channel>;
  management?: RuntimeManager;
  telegramPairing?: TelegramPairingService;
  connections?: ConnectionService;
  targetPairing?: TargetPairingService;
  onCallCreated?: (call: CallStatus) => Promise<void>;
  onEnd?: (call: CallStatus) => Promise<void>;
  onResult?: (result: DelegationResult) => Promise<void>;
}

const idParams = Type.Object({ call_id: RefSchema });
const tokenDigest = (value: string) => createHash('sha256').update(value).digest();

export async function createBridgeServer(options: BridgeServerOptions) {
  if (options.controlToken.length < 32 || /\s/.test(options.controlToken)) {
    throw new Error('A control token of at least 32 non-whitespace characters is required');
  }
  const { config, store } = options;
  const keysAdmin = !!(options.console?.account && options.dataDirectory && isMainData(options.dataDirectory));
  const ready = { has: (channel: Channel) => options.readyChannels?.has(channel) ?? false };
  const activeTargets = () => config.targets.filter(t => t.enabled && config.channels[t.channel].enabled);
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024, maxParamLength: 2048, // signed call links are long
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  // An empty body sent with a JSON Content-Type (common from scripts doing DELETE/GET) means "no body",
  // not a bad request. Everything else is parsed by Fastify's own JSON parser.
  const jsonParser = app.getDefaultJsonParser('error', 'ignore');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (typeof body !== 'string' || body.trim() === '') return done(null, undefined);
    jsonParser(request, body, done);
  });
  const agents = new WeakMap<FastifyRequest, AgentCredential>();
  let closing = false;
  app.addHook('onClose', async () => { closing = true; });
  const expected = tokenDigest(`Bearer ${options.controlToken}`);
  await app.register(swagger, { openapi: { info: { title: 'VoxDock control API', version: '1.0.0' } } });
  app.addHook('onRequest', async (request, reply) => {
    if (options.console?.account) {
      const denied = enforceConsoleManagementAccess(request, reply, options.console.account, options.console.trustedProxyAddresses);
      if (denied) return denied;
    }
    if (request.routeOptions.url === '/healthz') return;
    const route = request.routeOptions.url ?? '';
    if (route.startsWith('/admin/v1/') || route.startsWith('/v1/console/')) {
      reply.header('cache-control', 'no-store');
      reply.header('x-content-type-options', 'nosniff');
      reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    }
    if (options.console && (route.startsWith('/admin/v1/') || route.startsWith('/console') || route === '/')) return;
    // Call links carry their own signature made with the control token; no bearer header is possible from a browser click.
    if (route === '/call-link/:token') return;
    // The call scripts page checks its own access key and cookie.
    if (route === '/scripts' || route.startsWith('/scripts/')) return;
    // The user MCP checks the console username and password itself.
    if ((route === '/mcp' || route === '/mcp/:key' || route === '/start') && options.console?.account) return;
    // The ElevenLabs keys page (main bridge only) checks its own sign-in.
    if (keysAdmin && (route === '/admin' || route.startsWith('/admin/keys/'))) return;
    const authorization = request.headers.authorization ?? '';
    if (!timingSafeEqual(tokenDigest(authorization), expected)) {
      const agent = authorization.startsWith('Bearer ') ? options.agents?.authenticate(authorization.slice(7)) : undefined;
      if (!agent) return reply.code(401).send({ error: 'unauthorized' });
      const allowed = (request.method === 'GET' && ['/v1/capabilities', '/v1/targets', '/v1/calls/:call_id'].includes(route)) ||
        (request.method === 'POST' && (route === '/v1/calls' || (route === '/v1/calls/:call_id/end' && agent.can_end_calls)));
      if (!allowed) return reply.code(403).send({ error: 'forbidden' });
      agents.set(request, agent);
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DomainError) return reply.code(error.statusCode).send({ error: error.code });
    if (typeof error === 'object' && error !== null) {
      if (('validation' in error && error.validation) || ('statusCode' in error && error.statusCode === 400)) return reply.code(400).send({ error: 'invalid_request' });
      if ('statusCode' in error && error.statusCode === 429) return reply.code(429).send({ error: 'rate_limited' });
      if ('statusCode' in error && error.statusCode === 413) return reply.code(413).send({ error: 'body_too_large' });
    }
    return reply.code(500).send({ error: 'internal_error' });
  });
  const getCall = (id: string) => {
    const call = store.getCall(id);
    if (!call) throw new DomainError('call_not_found', 404);
    return call;
  };
  const failDispatch = (callId: string) => {
    if (closing) return;
    const call = store.getCall(callId);
    if (!call || call.state === 'ended' || call.state === 'uncertain') return;
    store.transition(callId, call.state === 'requested' ? 'ended' : 'uncertain', { reason: 'dispatch_failed' });
  };
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/v1/openapi.json', async () => app.swagger());
  app.get('/v1/capabilities', async () => ({
    schema_version: 1, implementation_version: '0.1.0', server_time: new Date().toISOString(), max_request_ttl_seconds: config.calling.max_request_ttl_seconds, mode: options.mode ?? 'native',
    calling_enabled: config.calling.enabled && !store.isPaused(false),
    max_concurrent_calls: 1,
    channels: Object.fromEntries((['telegram', 'whatsapp'] as const).map(channel => [channel, {
      enabled: config.channels[channel].enabled, ready: ready.has(channel),
      reason: ready.has(channel) ? null : 'adapter_not_ready',
    }])),
  }));
  app.get('/v1/targets', async request => agents.has(request) ? activeTargets().filter(t => agents.get(request)!.allowed_targets.includes(t.id)).map(t => ({ id: t.id, channel: t.channel, enabled: t.enabled })) : activeTargets().map(t => ({
    id: t.id, channel: t.channel, account_ref: t.account_ref, principal_ref: t.principal_ref, enabled: t.enabled,
  })));
  app.get('/v1/calls', async () => ({ calls: store.listCalls() }));
  app.post<{ Body: CallRequest }>('/v1/calls', {
    schema: { body: CallRequestSchema, response: { 202: CallStatusSchema } },
  }, async (request, reply) => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[\x21-\x7e]{1,200}$/.test(key)) {
      return reply.code(400).send({ error: 'idempotency_key_required' });
    }
    const target = activeTargets().find(t => t.id === request.body.target_id);
    const agent = agents.get(request);
    if (agent && !agent.allowed_targets.includes(request.body.target_id)) throw new DomainError('forbidden', 403);
    const result = store.createCall(agent ? `agent:${agent.id}` : 'operator', key, request.body, {
      enabled: config.calling.enabled && !store.isPaused(false) && !!target && ready.has(target.channel) && !!options.onCallCreated,
      allowedTargets: new Set(activeTargets().map(t => t.id)), maxTtlSeconds: config.calling.max_request_ttl_seconds,
      ...(target ? { channel: target.channel } : {}),
    });
    if (!result.replayed && options.onCallCreated) {
      const start = options.onCallCreated;
      setImmediate(() => { if (closing) return; void start(result.call).catch(() => failDispatch(result.call.call_id)); });
    }
    return reply.code(202).send(result.call);
  });
  // A website visitor asked for a call: one WhatsApp call to the number they typed. Operator token only, so scoped agents cannot use it.
  // `language` is optional: zh calls in Chinese; any other language (a lead's "ms" for example) is called in English; none = as before.
  app.post<{ Body: { request_ref: string; phone: string; name?: string; company?: string; language?: unknown } }>('/v1/visitor-calls', {
    schema: { body: Type.Object({ request_ref: RefSchema, phone: Type.String({ maxLength: 40 }), name: Type.Optional(Type.String({ maxLength: 400 })), company: Type.Optional(Type.String({ maxLength: 400 })), language: Type.Optional(Type.Unknown()) }, { additionalProperties: false }), response: { 202: CallStatusSchema } },
  }, async (request, reply) => {
    try {
      const result = store.createVisitorCall(request.body, {
        enabled: config.calling.enabled && !store.isPaused(false) && !!config.visitor_calls && ready.has('whatsapp') && !!options.onCallCreated,
        maxTtlSeconds: config.calling.max_request_ttl_seconds, maxPerNumberPerDay: config.visitor_calls?.max_per_number_per_day ?? 2,
      });
      if (!result.replayed && options.onCallCreated) {
        const start = options.onCallCreated;
        setImmediate(() => { if (closing) return; void start(result.call).catch(() => failDispatch(result.call.call_id)); });
      }
      return reply.code(202).send(result.call);
    } catch (error) {
      // Another call is in progress: the visitor is told to try again shortly.
      if (error instanceof DomainError && error.code === 'call_capacity') return reply.code(409).send({ error: 'busy' });
      throw error;
    }
  });
  // Leads: people to call later. Operator token only. Storing a lead never places a call. A lead is never refused
  // for its content: a wrong field is kept or corrected and written in the lead's `problems`.
  app.post('/v1/leads', { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const result = store.leads.add(leadItems(request.body));
    return reply.code(result.created > 0 ? 201 : 200).send(result);
  });
  app.get<{ Querystring: { status?: string; limit?: string; before?: string } }>('/v1/leads', async request => {
    const { status, limit, before } = request.query ?? {};
    return store.leads.list({ ...(typeof status === 'string' && status ? { status } : {}), ...(typeof before === 'string' && before ? { before } : {}),
      ...(typeof limit === 'string' && /^\d+$/.test(limit) ? { limit: Number(limit) } : {}) });
  });
  app.get<{ Params: { lead_id: string } }>('/v1/leads/:lead_id', async (request, reply) => {
    const lead = store.leads.get(request.params.lead_id);
    return lead ?? reply.code(404).send({ error: 'lead_not_found' });
  });
  // Changes only the fields sent (status, attempts, call record, details...). Bad values are kept out and labeled, never refused.
  app.patch<{ Params: { lead_id: string } }>('/v1/leads/:lead_id', { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const lead = store.leads.update(request.params.lead_id, request.body);
    return lead ?? reply.code(404).send({ error: 'lead_not_found' });
  });
  app.delete<{ Params: { lead_id: string } }>('/v1/leads/:lead_id', async (request, reply) => {
    const lead = store.leads.remove(request.params.lead_id);
    return lead ? { deleted: true, lead } : reply.code(404).send({ error: 'lead_not_found' });
  });
  registerScriptsPage(app, { store, controlToken: options.controlToken });
  if (options.console?.account && options.dataDirectory)
    registerUserMcp(app, { config, account: options.console.account, controlToken: options.controlToken, dataDirectory: options.dataDirectory, publicOrigin: options.console.publicOrigin });
  if (keysAdmin && options.console?.account && options.dataDirectory)
    registerKeysAdmin(app, { account: options.console.account, controlToken: options.controlToken, publicOrigin: options.console.publicOrigin,
      poolFile: poolFileFor(options.dataDirectory), mainData: options.dataDirectory, primaryKeyFile: config.live.api_key_file ?? '',
      mainAgent: config.live.elevenlabs?.agent_ids?.whatsapp, log: line => app.log.warn(line) });
  // One signed link = one call to one lead. Opening it only shows a confirm page (chat apps open links to
  // build previews); the call is placed by the button's POST. Clicking again replays the same call, never redials.
  const leadPage = (reply: FastifyReply, code: number, title: string, lines: string[], button?: string) =>
    reply.code(code).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store')
      .header('referrer-policy', 'no-referrer').header('x-robots-tag', 'noindex').send(callLinkPage(title, lines, button));
  const leadLines = (lead: CallLead) => [lead.name ? `Name: ${lead.name}` : '', lead.company ? `Company: ${lead.company}` : '', `Phone: ${lead.phone}`, 'Source: Google Maps lead'].filter(Boolean);
  app.get<{ Params: { token: string } }>('/call-link/:token', async (request, reply) => {
    const lead = readCallLinkToken(options.controlToken, request.params.token);
    if (!lead) return leadPage(reply, 404, 'Link not valid', ['This call link is damaged or has expired.']);
    return leadPage(reply, 200, 'Call this lead?', leadLines(lead), 'Call now');
  });
  app.post<{ Params: { token: string } }>('/call-link/:token', async (request, reply) => {
    const lead = readCallLinkToken(options.controlToken, request.params.token);
    if (!lead) return leadPage(reply, 404, 'Link not valid', ['This call link is damaged or has expired.']);
    try {
      const result = store.createVisitorCall({ request_ref: `lead:${lead.source}:${lead.id}`, phone: lead.phone,
        ...(lead.name ? { name: lead.name } : {}), ...(lead.company ? { company: lead.company } : {}) }, {
        enabled: config.calling.enabled && !store.isPaused(false) && ready.has('whatsapp') && !!options.onCallCreated,
        maxTtlSeconds: config.calling.max_request_ttl_seconds, maxPerNumberPerDay: config.visitor_calls?.max_per_number_per_day ?? 2,
      });
      if (!result.replayed && options.onCallCreated) {
        const start = options.onCallCreated;
        setImmediate(() => { if (closing) return; void start(result.call).catch(() => failDispatch(result.call.call_id)); });
      }
      return leadPage(reply, 200, result.replayed ? 'Already called' : 'Calling now', [...leadLines(lead),
        result.replayed ? `This link was already used. Call status: ${result.call.state}.` : 'The phone is ringing. You can close this page.']);
    } catch (error) {
      const code = error instanceof DomainError ? error.code : 'internal_error';
      const why: Record<string, string> = { call_capacity: 'Another call is in progress. Try again in a few minutes.', calling_disabled: 'Calling is not available right now (WhatsApp not ready or calling paused).',
        phone_limit: 'This number has already been called the maximum times today.', invalid_phone: 'The phone number in this link is not valid.' };
      return leadPage(reply, 409, 'Call not placed', [...leadLines(lead), why[code] ?? `The call could not be placed (${code}).`]);
    }
  });
  app.get<{ Params: { call_id: string } }>('/v1/calls/:call_id', {
    schema: { params: idParams, response: { 200: CallStatusSchema } },
  }, async request => scopedCall(request, request.params.call_id));
  const scopedCall = (request: FastifyRequest, id: string) => {
    const call = getCall(id);
    const agent = agents.get(request);
    if (agent && (!agent.allowed_targets.includes(call.target_id) || !store.ownsCall(`agent:${agent.id}`, id))) throw new DomainError('call_not_found', 404);
    return call;
  };
  const endCall = (id: string, reply: FastifyReply) => {
    const call = getCall(id);
    if (call.state === 'uncertain') throw new DomainError('reconciliation_required', 409);
    if (call.state === 'ended' || call.state === 'ending') return call;
    if (call.state === 'requested') return store.transition(call.call_id, 'ended', { reason: 'cancelled_before_dial' });
    if (!options.onEnd) return reply.code(409).send({ error: 'reconciliation_required' });
    const ending = store.transition(call.call_id, 'ending');
    setImmediate(() => { if (closing) return; void options.onEnd!(ending).catch(() => failDispatch(call.call_id)); });
    return reply.code(202).send(ending);
  };
  app.post<{ Params: { call_id: string } }>('/v1/calls/:call_id/end', { schema: { params: idParams } }, async (request, reply) => { scopedCall(request, request.params.call_id); return endCall(request.params.call_id, reply); });
  const consoleService = createConsoleService(options);
  app.post('/v1/control/pause', async () => consoleService.pause());
  app.post('/v1/control/resume', async () => consoleService.resume());
  registerConsoleRoutes(app, '/v1/console', options, endCall);
  registerAgentRoutes(app, '/v1/console', options);
  if (options.console) await registerConsole(app, options.console, admin => { registerConsoleRoutes(admin, '', options, endCall); registerAgentRoutes(admin, '', options); });
  app.get<{ Querystring: { after?: string; limit?: string } }>('/v1/events', async (request, reply) => {
    const { after = '0', limit = '100' } = request.query;
    if (!/^\d+$/.test(after) || !/^\d+$/.test(limit) || !Number.isSafeInteger(Number(after)) || Number(limit) < 1 || Number(limit) > 500) {
      return reply.code(400).send({ error: 'invalid_cursor' });
    }
    const events = store.events(Number(after), Number(limit));
    return { events, next_cursor: events.at(-1)?.cursor ?? Number(after) };
  });
  app.get<{ Params: { call_id: string } }>('/v1/calls/:call_id/record', { schema: { params: idParams } }, async request => ({
    schema_version: 1, mode: options.mode ?? 'native', ...store.getRecord(request.params.call_id),
  }));
  app.post<{ Params: { call_id: string; delegation_id: string }; Body: DelegationResult }>(
    '/v1/calls/:call_id/delegations/:delegation_id/results', {
      schema: { params: Type.Object({ call_id: RefSchema, delegation_id: RefSchema }), body: DelegationResultSchema },
    }, async (request, reply) => {
      if (request.body.call_id !== request.params.call_id || request.body.delegation_id !== request.params.delegation_id) {
        return reply.code(409).send({ error: 'result_identity_mismatch' });
      }
      const result = store.recordResult(request.body);
      if (!result.replayed && result.playback_status === 'eligible' && options.onResult) {
        // Eligibility is advisory; the session coordinator rechecks immediately before speaking.
        await options.onResult(result.result);
      }
      return { accepted: true, playback_status: result.playback_status, replayed: result.replayed };
    },
  );
  return app;
}
