// Daily lead caller, started by railway-start.mjs with the service and restarted if it stops.
// It reads /data/lead-caller.json every minute (no file: it waits and does nothing). Example:
//   { "timezone": "Asia/Kuala_Lumpur", "windows": [["10:00", "12:00"], ["13:00", "17:30"]],
//     "rest_seconds": [240, 480],
//     "accounts": [{ "name": "admin", "path": "", "token_file": "/data/control.token" },
//                  { "name": "user001", "path": "/u/user001", "token_file": "/data/users/user001/control.token" }] }
// Inside a window, each account calls its next lead that is still "new" and never tried, one call at a time,
// then rests a random time from rest_seconds. Each lead is called once; an unclear result is never redialled.
// Every problem is logged and the caller carries on.
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Minutes since midnight of `now` in `timeZone`. */
export function minutesIn(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = type => Number(parts.find(part => part.type === type)?.value);
  return get('hour') * 60 + get('minute');
}
const toMinutes = text => { const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim()); return match ? Number(match[1]) * 60 + Number(match[2]) : NaN; };

/** The calling window open at `now`, as { endsInMs }, or undefined when calls should not start. Bad windows are skipped. */
export function openWindow(now, schedule) {
  const timeZone = schedule?.timezone || 'Asia/Kuala_Lumpur';
  let minute; try { minute = minutesIn(now, timeZone); } catch { minute = minutesIn(now, 'Asia/Kuala_Lumpur'); }
  for (const window of Array.isArray(schedule?.windows) ? schedule.windows : []) {
    const start = toMinutes(window?.[0]), end = toMinutes(window?.[1]);
    if (Number.isFinite(start) && Number.isFinite(end) && minute >= start && minute < end) return { endsInMs: (end - minute) * 60000 };
  }
  return undefined;
}

/** Rest after a call, in ms: random within rest_seconds (default 4 to 8 minutes). */
export function restMs(schedule, random = Math.random) {
  const [low, high] = Array.isArray(schedule?.rest_seconds) ? schedule.rest_seconds.map(Number) : [];
  const min = Number.isFinite(low) && low >= 60 ? low : 240;
  const max = Number.isFinite(high) && high >= min ? high : Math.max(min, 480);
  return Math.round((min + random() * (max - min)) * 1000);
}

/** The next lead to call: status new, never tried, has a mobile number not used by another tried lead, not dialled before. */
export function pickLead(leads, dialledRefs, skip = new Set()) {
  const list = Array.isArray(leads) ? leads.filter(lead => lead && typeof lead === 'object') : [];
  const refs = (Array.isArray(dialledRefs) ? dialledRefs : []).map(String);
  const used = new Set(list.filter(lead => lead.status !== 'new' || lead.attempts).map(lead => lead.mobile_e164));
  const dialled = lead => refs.some(ref => (lead.external_ref && ref === `lead-${lead.external_ref}`) || (lead.lead_id && ref.includes(lead.lead_id)));
  return list
    .filter(lead => lead.status === 'new' && !lead.attempts && !lead.last_call_id && lead.mobile_e164 && !used.has(lead.mobile_e164) && !skip.has(lead.lead_id) && !dialled(lead))
    .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
}

export function createLeadCaller({ host, scheduleFile, log = console.log, fetchImpl = fetch, readText = path => readFileSync(path, 'utf8'), now = () => new Date(), wait = sleep }) {
  const clock = () => { try { return now().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kuala_Lumpur' }); } catch { return ''; } };
  const say = (who, text) => log(`${clock()} [lead-caller ${who}] ${text}`);
  let logFile;
  const record = entry => { if (!logFile) return; try { appendFileSync(logFile, JSON.stringify({ at: now().toISOString(), ...entry }) + '\n'); } catch (error) { say('log', `log write problem: ${error?.message ?? error}`); } };
  const schedule = () => {
    try { const value = JSON.parse(readText(scheduleFile)); logFile = typeof value?.log === 'string' ? value.log : '/data/campaign/dialer-log.jsonl'; return value; }
    catch { return undefined; }
  };
  async function api(account, path, method = 'GET', body) {
    const token = readText(account.token_file).trim();
    const response = await fetchImpl(host + (account.path || '') + path, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
    const text = await response.text(); let json; try { json = JSON.parse(text); } catch { /* text only */ }
    return { status: response.status, json, text };
  }
  async function allLeads(account) {
    const out = []; let before = '';
    for (let page = 0; page < 20; page++) {
      const result = await api(account, '/v1/leads?limit=500' + (before ? '&before=' + encodeURIComponent(before) : ''));
      if (result.status !== 200) throw new Error(`lead list HTTP ${result.status}`);
      const leads = Array.isArray(result.json?.leads) ? result.json.leads : [];
      out.push(...leads); before = result.json?.next_before; if (!before || !leads.length) break;
    }
    return out;
  }
  const mark = async (account, lead, change) => {
    try { const result = await api(account, `/v1/leads/${lead.lead_id}`, 'PATCH', change); if (result.status !== 200) say(account.name, `lead update HTTP ${result.status}`); }
    catch (error) { say(account.name, `lead update problem: ${error?.message ?? error}`); }
  };
  function conversation(value) {
    const turns = [];
    for (const fragment of Array.isArray(value?.transcripts) ? value.transcripts : []) {
      const who = fragment?.speaker === 'assistant' ? 'agent' : 'lead', text = String(fragment?.text ?? '');
      if (turns.at(-1)?.who === who) turns.at(-1).text += text; else turns.push({ who, text });
    }
    return turns;
  }
  async function callOne(account) {
    const status = await api(account, '/v1/console/control/status');
    if (status.json?.calling && status.json.calling.accepting_calls === false) {
      say(account.name, `not accepting calls right now (${status.json.calling.status}); trying again after the rest`);
      record({ account: account.name, problem: 'not accepting', status: status.json.calling.status }); return;
    }
    const leads = await allLeads(account);
    const calls = await api(account, '/v1/calls?limit=500').catch(() => undefined);
    const refs = (Array.isArray(calls?.json?.calls) ? calls.json.calls : []).map(item => (item?.call ?? item)?.correlation_ref ?? '');
    const lead = pickLead(leads, refs, account.skip);
    if (!lead) { say(account.name, 'no new lead found'); record({ account: account.name, problem: 'no new lead' }); return; }
    const label = lead.company || lead.name || '(no name)';
    await mark(account, lead, { status: 'calling', attempts: 1, last_attempt_at: now().toISOString() });
    let started;
    try {
      started = await api(account, '/v1/visitor-calls', 'POST', { request_ref: `lead:${account.name}:${lead.lead_id}:a1`, phone: lead.mobile_e164,
        ...(lead.name ? { name: String(lead.name).slice(0, 400) } : {}), ...(lead.company ? { company: String(lead.company).slice(0, 400) } : {}),
        ...(!lead.name && !lead.company ? { name: '老板' } : {}), ...(lead.suggested_language ? { language: lead.suggested_language } : {}) });
    } catch (error) {
      account.skip.add(lead.lead_id);
      say(account.name, `${label}: request result unknown (${error?.message ?? error}); not redialling`);
      await mark(account, lead, { last_outcome: 'request result unknown, not redialled' });
      record({ account: account.name, lead_id: lead.lead_id, company: label, outcome: 'unknown' }); return;
    }
    if (!started.json?.call_id) {
      if (started.status !== 409 && started.status !== 503) account.skip.add(lead.lead_id);
      say(account.name, `${label}: call not started, HTTP ${started.status} ${started.text.slice(0, 120)}`);
      await mark(account, lead, { status: 'new', attempts: 0, last_attempt_at: null, last_outcome: `call not started: HTTP ${started.status}` });
      record({ account: account.name, lead_id: lead.lead_id, company: label, outcome: 'not started', http: started.status }); return;
    }
    const id = started.json.call_id;
    say(account.name, `calling ${label}`);
    await mark(account, lead, { last_call_id: id });
    let call = started.json, connected = false;
    for (let i = 0; i < 120 && !['ended', 'uncertain'].includes(call?.state); i++) {
      await wait(4000);
      try { const latest = await api(account, `/v1/calls/${id}`); if (latest.json?.state) call = latest.json; if (call.state === 'connected') connected = true; }
      catch (error) { say(account.name, `status read problem: ${error?.message ?? error}`); }
    }
    await wait(5000);
    let turns = [];
    try { turns = conversation((await api(account, `/v1/calls/${id}/record`)).json); } catch (error) { say(account.name, `record read problem: ${error?.message ?? error}`); }
    if (turns.some(turn => turn.who === 'lead') || call?.reason === 'live_closed') connected = true;
    const outcome = `${call?.state ?? 'unknown'} ${call?.reason ?? ''}`.trim();
    const leadStatus = connected ? 'called' : call?.reason === 'ring_timeout' || call?.state === 'ended' ? 'no_answer' : 'failed';
    await mark(account, lead, { status: leadStatus, last_outcome: outcome });
    say(account.name, `${label}: ${leadStatus} (${outcome})`);
    record({ account: account.name, lead_id: lead.lead_id, company: label, call_id: id, status: leadStatus, outcome, turns });
  }
  async function run(name, stopped) {
    const account = { name, skip: new Set() };
    let wasOpen = false;
    while (!stopped()) {
      const current = schedule();
      const settings = (Array.isArray(current?.accounts) ? current.accounts : []).find(item => item?.name === name);
      const window = current && settings ? openWindow(now(), current) : undefined;
      if (!window) { if (wasOpen) say(name, 'window closed, waiting for the next one'); wasOpen = false; await wait(60000); continue; }
      if (!wasOpen) say(name, 'window open, calling');
      wasOpen = true;
      Object.assign(account, { path: String(settings.path ?? ''), token_file: String(settings.token_file ?? '') });
      try { await callOne(account); } catch (error) { say(name, `problem, continuing: ${error?.message ?? error}`); record({ account: name, problem: String(error?.message ?? error).slice(0, 300) }); }
      const rest = restMs(current);
      say(name, `resting ${(rest / 60000).toFixed(1)} min`);
      await wait(rest);
    }
  }
  /** Starts one loop per account named in the schedule (checked every minute), each a minute apart. */
  async function start(stopped = () => false) {
    const running = new Set();
    say('runner', `started; schedule file ${scheduleFile}`);
    while (!stopped()) {
      for (const item of Array.isArray(schedule()?.accounts) ? schedule().accounts : []) {
        const name = typeof item?.name === 'string' ? item.name : '';
        if (!name || running.has(name)) continue;
        const delay = running.size * 60000; running.add(name);
        void (async () => { await wait(delay); await run(name, stopped); })().catch(error => say(name, `loop stopped: ${error?.message ?? error}`));
      }
      await wait(60000);
    }
  }
  return { start, callOne, schedule };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.on('uncaughtException', error => console.log(`[lead-caller] problem, continuing: ${error?.message ?? error}`));
  process.on('unhandledRejection', error => console.log(`[lead-caller] problem, continuing: ${error?.message ?? error}`));
  const [host, scheduleFile] = process.argv.slice(2);
  void createLeadCaller({ host: host || 'http://127.0.0.1:8080', scheduleFile: scheduleFile || '/data/lead-caller.json' }).start();
}
