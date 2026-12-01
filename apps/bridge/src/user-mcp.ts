import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { BridgeConfig } from '@voxdock/config';
import type { ConsoleAccountStore } from './console-account.js';
import { handleUserMcp, type UserOps } from '../../mcp/src/user-tools.js';

// Remote MCP at /mcp for this bridge's user. The AI agent stores the user's console username and
// password and sends them as HTTP Basic auth; they are checked against the same console login.
export interface UserMcpOptions {
  config: BridgeConfig;
  account: ConsoleAccountStore;
  controlToken: string;
  dataDirectory: string;
  publicOrigin: string;
}
interface PromptVersion { version: number; at: string; by: string; note: string; prompt: string; first_message: string; end_call_rule?: string }
type PromptChange = { prompt?: string | undefined; first_message?: string | undefined; end_call_rule?: string | undefined; note?: string | undefined };
const ELEVENLABS = 'https://api.elevenlabs.io/v1/convai/agents';
const SHARED_ANSWER = 'You are using the shared default agent, so its script cannot be read or changed here. Ask the admin for your own agent.';

export function registerUserMcp(app: FastifyInstance, options: UserMcpOptions) {
  const accepted = new Map<string, number>(); // digest of username:password -> credential revision
  const failures: number[] = [];
  const historyFile = join(options.dataDirectory, 'prompt-history.json');

  async function signedIn(request: FastifyRequest): Promise<string | 'too_many' | undefined> {
    const header = request.headers.authorization ?? '';
    if (!header.startsWith('Basic ')) return undefined;
    let decoded = '';
    try { decoded = Buffer.from(header.slice(6), 'base64').toString('utf8'); } catch { return undefined; }
    const split = decoded.indexOf(':');
    if (split < 1) return undefined;
    const username = decoded.slice(0, split); const password = decoded.slice(split + 1);
    const digest = createHash('sha256').update(decoded).digest('hex');
    const revision = options.account.credentialRevision();
    if (accepted.get(digest) === revision) return username;
    const now = Date.now();
    while (failures.length && failures[0]! < now - 60000) failures.shift();
    if (failures.length >= 10) return 'too_many';
    if (await options.account.authenticate(username, password)) { accepted.set(digest, revision); return username; }
    failures.push(now);
    return undefined;
  }

  const agentId = () => options.config.live.elevenlabs?.agent_ids?.whatsapp;
  const shared = () => existsSync(join(options.dataDirectory, 'shared-agent'));
  const apiKey = () => readFileSync(options.config.live.api_key_file ?? '', 'utf8').trim();
  async function elevenlabs(method: 'GET' | 'PATCH', body?: unknown): Promise<Record<string, any>> {
    const id = agentId();
    if (!id) throw Object.assign(new Error('No ElevenLabs agent is set for this user.'), { code: 'no_agent' });
    const response = await fetch(`${ELEVENLABS}/${encodeURIComponent(id)}`, {
      method, signal: AbortSignal.timeout(15000),
      headers: { 'xi-api-key': apiKey(), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw Object.assign(new Error(`ElevenLabs answered HTTP ${response.status}: ${text.slice(0, 200)}`), { code: 'elevenlabs_error' });
    try { return JSON.parse(text); } catch { return {}; }
  }
  const readHistory = (): PromptVersion[] => {
    try { const list = JSON.parse(readFileSync(historyFile, 'utf8')); return Array.isArray(list) ? list : []; }
    catch { return []; }
  };
  // The hang-up rule is the description of the agent's built-in end_call tool: it decides when the agent ends a call.
  const read = async () => {
    const agent = await elevenlabs('GET');
    const a = agent?.conversation_config?.agent ?? {};
    const endCall = a?.prompt?.built_in_tools?.end_call;
    return { text: { prompt: String(a?.prompt?.prompt ?? ''), first_message: String(a?.first_message ?? ''), end_call_rule: String(endCall?.description ?? '') },
      endCall: endCall && typeof endCall === 'object' ? endCall as Record<string, unknown> : undefined };
  };
  const current = async () => (await read()).text;

  function opsFor(request: FastifyRequest, username: string): UserOps {
    // The original visitor address goes along, so the console's remote-management rule applies as usual.
    const forwarded = request.headers['x-forwarded-for'];
    const headers: Record<string, string> = { authorization: `Bearer ${options.controlToken}`, ...(typeof forwarded === 'string' ? { 'x-forwarded-for': forwarded } : {}) };
    const inject = async (method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) => {
      const response = await app.inject({ method, url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
      let parsed: unknown = response.body;
      try { parsed = JSON.parse(response.body); } catch { /* keep text */ }
      return { status: response.statusCode, body: parsed };
    };
    const update = async (change: PromptChange) => {
      if (shared()) return { changed: false, reason: SHARED_ANSWER };
      if (change.prompt === undefined && change.first_message === undefined && change.end_call_rule === undefined) return { changed: false, reason: 'Nothing to change: give prompt, first_message and/or end_call_rule.' };
      const { text: before, endCall } = await read();
      const history = readHistory();
      const version = (history.at(-1)?.version ?? 0) + 1;
      history.push({ version, at: new Date().toISOString(), by: username, note: change.note ?? '', ...before });
      // A history problem is labelled on the answer; it never stops the change itself.
      let historyProblem: string | undefined;
      try { writeFileSync(historyFile, JSON.stringify(history.slice(-200), null, 2), { mode: 0o600 }); }
      catch (error) { historyProblem = `previous version NOT saved: ${(error as Error)?.message ?? error}`; app.log.error({ err: error }, 'prompt_history_write_failed'); }
      const agent: Record<string, unknown> = {};
      const prompt: Record<string, unknown> = {};
      if (change.prompt !== undefined) prompt.prompt = change.prompt;
      // The whole end_call tool is sent with only its description changed, so its other settings are kept.
      if (change.end_call_rule !== undefined) prompt.built_in_tools = { end_call: { ...(endCall ?? { type: 'system', name: 'end_call', params: { system_tool_type: 'end_call' } }), description: change.end_call_rule } };
      if (Object.keys(prompt).length) agent.prompt = prompt;
      if (change.first_message !== undefined) agent.first_message = change.first_message;
      await elevenlabs('PATCH', { conversation_config: { agent } });
      const note = 'Applies to calls that start from now on. Copies in other ElevenLabs accounts update within 5 minutes.';
      // A new script with an old hang-up rule pulls calls back to the old topic: say so.
      const reminder = change.prompt !== undefined && change.end_call_rule === undefined && before.end_call_rule
        ? { hang_up_rule_unchanged: `The hang-up rule still says: "${before.end_call_rule.slice(0, 300)}". If that belongs to the old script, change it with end_call_rule.` } : {};
      return historyProblem
        ? { changed: true, previous_version_saved: null, history_problem: historyProblem, note, ...reminder }
        : { changed: true, previous_version_saved: version, note, ...reminder };
    };
    return {
      // The user's own sign-in page: /u/<id> for a user folder, the console for the main account.
      consoleUrl: () => basename(dirname(options.dataDirectory)) === 'users' ? `${options.publicOrigin}/u/${basename(options.dataDirectory)}` : `${options.publicOrigin}/console/`,
      request: inject,
      whoami: async () => {
        const settings = await inject('GET', '/v1/console/settings/configuration');
        const s = (settings.body as any)?.settings;
        return { username, agent_id: agentId() ?? null, shared_default_agent: shared(), calling_enabled: s?.calling?.enabled ?? null, whatsapp_enabled: s?.whatsapp?.enabled ?? null };
      },
      getPrompt: async () => shared() ? { shared_default_agent: true, reason: SHARED_ANSWER } : { agent_id: agentId(), ...(await current()) },
      updatePrompt: update,
      promptHistory: async () => ({ versions: readHistory().slice().reverse().map(v => ({ version: v.version, at: v.at, by: v.by, note: v.note, prompt_chars: v.prompt.length, prompt_start: v.prompt.slice(0, 200), first_message: v.first_message, end_call_rule: v.end_call_rule ?? null })) }),
      restorePrompt: async version => {
        const saved = readHistory().find(v => v.version === version);
        if (!saved) return { changed: false, reason: `Version ${version} is not in the history.` };
        return update({ prompt: saved.prompt, first_message: saved.first_message, ...(saved.end_call_rule !== undefined ? { end_call_rule: saved.end_call_rule } : {}), note: `restore version ${version}` });
      },
    };
  }

  // Private link for apps that cannot send a login header (Claude app web and mobile connectors):
  // /mcp/<key>, where the key is the user's own random link key (made with scripts/mcp-link.mjs).
  const linkFile = join(options.dataDirectory, 'mcp-link-key');
  const linkUser = (key: unknown): string | 'too_many' | undefined => {
    const now = Date.now();
    while (failures.length && failures[0]! < now - 60000) failures.shift();
    if (failures.length >= 10) return 'too_many';
    let expected = '';
    try { expected = readFileSync(linkFile, 'utf8').trim(); } catch { /* no link made for this user */ }
    const given = typeof key === 'string' ? key : '';
    const a = createHash('sha256').update(given).digest(), b = createHash('sha256').update(expected).digest();
    if (expected.length >= 32 && timingSafeEqual(a, b)) return options.account.read().username;
    failures.push(now);
    return undefined;
  };

  app.route({
    method: ['GET', 'POST', 'DELETE'], url: '/mcp/:key',
    handler: async (request, reply) => {
      const user = linkUser((request.params as { key?: unknown }).key);
      if (user === 'too_many') return reply.code(429).send({ error: 'too_many_failed_logins', message: 'Wait one minute and try again.' });
      if (!user) return reply.code(401).send({ error: 'unauthorized', message: 'This private link is not valid. Ask the admin for your current link.' });
      return serveMcp(request, reply, user);
    },
  });

  async function serveMcp(request: FastifyRequest, reply: FastifyReply, user: string) {
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) if (typeof value === 'string' && key !== 'authorization' && key !== 'cookie') headers.set(key, value);
      const web = new Request('http://localhost/mcp', { method: request.method, headers });
      try {
        const result = await handleUserMcp(web, request.method === 'POST' ? request.body : undefined, opsFor(request, user));
        reply.code(result.status);
        for (const [key, value] of result.headers) if (key !== 'content-length') reply.header(key, value);
        return reply.send(result.body);
      } catch (error) {
        request.log.error({ err: error }, 'mcp_request_failed');
        return reply.code(500).send({ error: 'mcp_failed', message: String((error as Error)?.message ?? error).slice(0, 200) });
      }
  }

  app.route({
    method: ['GET', 'POST', 'DELETE'], url: '/mcp',
    handler: async (request, reply) => {
      const user = await signedIn(request);
      if (user === 'too_many') return reply.code(429).send({ error: 'too_many_failed_logins', message: 'Wait one minute and try again.' });
      if (!user) return reply.code(401).header('www-authenticate', 'Basic realm="VoxDock MCP"').send({ error: 'unauthorized', message: 'Send the console username and password as HTTP Basic auth.' });
      return serveMcp(request, reply, user);
    },
  });

  // Start page for the user's AI agent: one URL that explains everything. Public, holds no secrets.
  app.get('/start', async (_request, reply) => reply.header('content-type', 'text/markdown; charset=utf-8').header('cache-control', 'no-store')
    .header('x-robots-tag', 'noindex').send(startPage(options)));
}

export function startPage(options: { dataDirectory: string; publicOrigin: string }): string {
  const isUser = basename(dirname(options.dataDirectory)) === 'users';
  const id = isUser ? basename(options.dataDirectory) : 'main';
  const base = `${options.publicOrigin}/u/${id}`;
  const mcp = `${base}/mcp`;
  const console = isUser ? base : `${options.publicOrigin}/console/`;
  return `# VoxDock setup for your AI agent (user: ${id})

You are an AI agent helping a VoxDock user. VoxDock makes real WhatsApp phone calls with an AI voice agent.
Follow these steps in order. Talk to the user in plain, short sentences.

## 1. Get the login
Ask the user for their VoxDock **username** and **password** if they have not given them. Keep them private: never post them anywhere else.

Make the login header value: \`Basic \` + base64 of \`username:password\`.
- PowerShell: \`[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('USERNAME:PASSWORD'))\`
- bash: \`printf '%s' 'USERNAME:PASSWORD' | base64\`

## 2. Connect the MCP server
- MCP URL: ${mcp}
- Transport: streamable HTTP
- Header: \`Authorization: Basic <code from step 1>\`

Claude Code (run in the user's project folder):
\`\`\`
claude mcp add --transport http voxdock ${mcp} --header "Authorization: Basic <code>"
\`\`\`
MCP tools added during a session appear only in a **new** session. Tell the user to start a new session (or restart their AI app) and continue from step 3 there.

Other MCP hosts: add an HTTP MCP server with the URL and header above in their MCP settings.

Claude app (web or mobile chat), which cannot send a header: the user adds their **private link** (from the admin, looks like \`${mcp}/<long key>\`) under Settings → Connectors → Add custom connector, with no sign-in. The private link is the login: keep it private.

Check the login works without waiting for a restart (should answer HTTP 200 with server name "voxdock-user"):
\`\`\`
curl -s -X POST ${mcp} -H "Authorization: Basic <code>" -H "content-type: application/json" -H "accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"setup","version":"1"}}}'
\`\`\`
HTTP 401 means the username or password is wrong. HTTP 429 means too many wrong tries: wait one minute.

## 3. Finish setup with setup_status
Run the \`setup_status\` tool. Repeat until it says \`"ready_to_call": true\`.
The receiving-number step is optional (only to receive calls); skip it unless the user wants it.
- Steps marked "you (on your phone, in the console)": tell the user exactly what to do (the tool gives the words and the console link: ${console}). Wait for them to say it is done, then run \`setup_status\` again.
- Steps marked "your AI can do this": do them yourself with \`update_settings\`.

## 4. First test call
When \`ready_to_call\` is true:
1. Ask the user for one phone number they can answer now (with country code, for example +60123456789).
2. Place one call with \`call_number\`. Only when the user asked; never call anyone else.
3. Follow it with \`get_call\` every few seconds until it ends. Then show the conversation with \`get_call_script\`.
4. Never redial automatically. If a result is unclear, ask the user.

## Other tools
\`whoami\`, \`resume_calling\`, \`get_settings\`, \`update_settings\`, \`list_calls\`, \`get_call\`, \`get_call_script\`, \`end_call\`, \`whatsapp_status\`, \`usage\`, \`get_agent_prompt\`, \`update_agent_prompt\`, \`list_prompt_history\`, \`restore_prompt\`.
`;
}
