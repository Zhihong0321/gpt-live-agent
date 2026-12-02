import { afterEach, expect, it } from 'vitest';
import { parseConfig } from '@voxdock/config';
import { CallStore, normaliseMobile } from '@voxdock/core';
import { createBridgeServer } from './server.js';

const now = new Date('2026-12-02T08:00:00Z');
const token = 'control-test-token-with-at-least-32-characters';
const config = () => parseConfig({
  security: { control_token_file: 'unused-test-reference' },
  calling: { enabled: true },
  visitor_calls: {},
  channels: { whatsapp: { enabled: true, account_ref: 'wa', endpoint: 'http://127.0.0.1:9', media_token_file: 'unused-test-reference' } },
  targets: [{ id: 'owner', channel: 'whatsapp', account_ref: 'wa', principal_ref: 'owner', peer_id: '60111111111' }],
  live: { api_key_file: 'unused-test-reference' },
  backend: { id: 'test', base_url: 'http://127.0.0.1:8090', request_token_file: 'unused-test-reference', event_signing_key_file: 'unused-test-reference' },
});
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const stop of cleanup.splice(0)) await stop(); });
async function setup() {
  const store = new CallStore(':memory:', { now: () => now });
  const started: string[] = [];
  const app = await createBridgeServer({ config: config(), store, controlToken: token, mode: 'simulation', readyChannels: new Set(['whatsapp']),
    onCallCreated: async call => { started.push(call.call_id); } });
  cleanup.push(async () => { await app.close(); store.close(); });
  const auth = { authorization: `Bearer ${token}` };
  const post = (payload: unknown, withAuth = true) => app.inject({ method: 'POST', url: '/v1/leads', ...(withAuth ? { headers: auth } : {}), payload: payload as object });
  const get = (url: string) => app.inject({ url, headers: auth });
  return { app, store, started, post, get };
}

it('stores a complete lead with its calling fields and never places a call', async () => {
  const { post, get, started } = await setup();
  expect((await post({ name: 'Ali' }, false)).statusCode).toBe(401);
  const response = await post({ external_ref: 'crm-1', name: 'Ali Ahmad', company: 'ACME Sdn Bhd', suggested_language: 'ms', address: '1 Jalan Ampang, KL',
    mobile_number: '+60123456789', email: 'ali@example.com', call_script: 'Offer the solar audit.', source: 'website' });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  expect(body).toMatchObject({ created: 1, existing: 0 });
  const lead = body.leads[0];
  expect(lead).toMatchObject({ external_ref: 'crm-1', name: 'Ali Ahmad', company: 'ACME Sdn Bhd', suggested_language: 'ms', address: '1 Jalan Ampang, KL',
    mobile_number: '+60123456789', mobile_e164: '+60123456789', email: 'ali@example.com', call_script: 'Offer the solar audit.', status: 'new',
    attempts: 0, max_attempts: 3, last_call_id: null, duplicate_of: null, extra: null, problems: [], created_at: now.toISOString() });
  expect(lead.lead_id).toMatch(/^lead_/);
  expect(started).toEqual([]);
  expect((await get(`/v1/leads/${lead.lead_id}`)).json()).toEqual(lead);
  expect((await get('/v1/leads/lead_missing')).statusCode).toBe(404);
  // The same external_ref returns the stored lead instead of a copy.
  const again = await post({ external_ref: 'crm-1', name: 'Changed' });
  expect(again.statusCode).toBe(200);
  expect(again.json()).toMatchObject({ created: 0, existing: 1, leads: [{ lead_id: lead.lead_id, name: 'Ali Ahmad' }] });
});

it('keeps a lead with bad fields and writes each problem on it', async () => {
  const { post } = await setup();
  const response = await post({ name: 42, mobile_number: '012-345 6789', email: 'not-an-email', status: 'hot', attempts: -1, max_attempts: 'x', favourite: 'tea' });
  expect(response.statusCode).toBe(201);
  const lead = response.json().leads[0];
  expect(lead).toMatchObject({ name: '42', mobile_number: '012-345 6789', mobile_e164: '+60123456789', email: 'not-an-email', status: 'new', attempts: 0, max_attempts: 3, extra: { favourite: 'tea' } });
  expect(lead.problems).toEqual([
    'name was not text; stored as text',
    'mobile_number had no country code; Malaysia (+60) was assumed',
    'email does not look like an email address; kept as sent',
    'status "hot" is not a known status; set to new',
    'attempts was not a whole number from 0 to 1000; set to 0',
    'max_attempts was not a whole number from 1 to 50; set to 3',
  ]);
  const empty = (await post({})).json().leads[0];
  expect(empty.problems).toEqual(['no mobile_number; this lead cannot be called until one is added', 'no name or company']);
  const unreadable = (await post({ name: 'Bee', mobile_number: 'call me' })).json().leads[0];
  expect(unreadable).toMatchObject({ mobile_number: 'call me', mobile_e164: null });
  expect(unreadable.problems).toEqual(['mobile_number is not a phone number that can be called; kept as sent']);
  const long = (await post({ name: 'x'.repeat(500), mobile_number: '+60111111111' })).json().leads[0];
  expect(long.name).toHaveLength(400);
  expect(long.problems).toEqual(['name was longer than 400 characters; cut to fit']);
});

it('accepts a batch, labels duplicates by mobile number, and lists newest first by status', async () => {
  const { post, get } = await setup();
  const response = await post({ leads: [
    { name: 'One', mobile_number: '+60 12-345 6789', status: 'callback' },
    { name: 'Two', mobile_number: '60123456789' },
    'not a lead',
  ] });
  expect(response.statusCode).toBe(201);
  const [one, two, odd] = response.json().leads;
  expect(response.json().created).toBe(3);
  expect(one).toMatchObject({ mobile_e164: '+60123456789', status: 'callback', duplicate_of: null });
  expect(two).toMatchObject({ mobile_e164: '+60123456789', duplicate_of: one.lead_id });
  expect(two.problems).toEqual([`same mobile number as lead ${one.lead_id}; stored as a duplicate`]);
  expect(odd.extra).toEqual({ value: 'not a lead' });
  expect(odd.problems[0]).toBe('lead 3 was not an object; what was sent is kept in extra.value');
  // A plain array is a batch too.
  expect((await post([{ name: 'Four', mobile_number: '+6599999999' }])).json().created).toBe(1);
  const all = (await get('/v1/leads')).json();
  expect(all.leads.map((lead: { name: string | null }) => lead.name)).toEqual(['Four', null, 'Two', 'One']);
  expect((await get('/v1/leads?status=callback')).json().leads.map((lead: { lead_id: string }) => lead.lead_id)).toEqual([one.lead_id]);
  const page = (await get('/v1/leads?limit=2')).json();
  expect(page.leads).toHaveLength(2);
  const next = (await get(`/v1/leads?limit=2&before=${page.next_before}`)).json();
  expect(next.leads.map((lead: { name: string | null }) => lead.name)).toEqual(['Two', 'One']);
  expect(next.next_before).toBeNull();
});

it('deletes one lead and only with the operator token', async () => {
  const { app, post, get } = await setup();
  const [keep, gone] = (await post([{ name: 'Keep', mobile_number: '+60111111111' }, { name: 'Gone', mobile_number: '+60122222222' }])).json().leads;
  const del = (id: string, withAuth = true) => app.inject({ method: 'DELETE', url: `/v1/leads/${id}`, ...(withAuth ? { headers: { authorization: `Bearer ${token}` } } : {}) });
  expect((await del(gone.lead_id, false)).statusCode).toBe(401);
  const deleted = await del(gone.lead_id);
  expect(deleted.statusCode).toBe(200);
  expect(deleted.json()).toEqual({ deleted: true, lead: gone });
  expect((await get(`/v1/leads/${gone.lead_id}`)).statusCode).toBe(404);
  expect((await del(gone.lead_id)).json()).toEqual({ error: 'lead_not_found' });
  expect((await get('/v1/leads')).json().leads.map((lead: { lead_id: string }) => lead.lead_id)).toEqual([keep.lead_id]);
});

it('accepts a JSON Content-Type with an empty body (scripts often send one on DELETE)', async () => {
  const { app, post } = await setup();
  const [lead] = (await post([{ name: 'Gone', mobile_number: '+60133333333' }])).json().leads;
  const deleted = await app.inject({ method: 'DELETE', url: `/v1/leads/${lead.lead_id}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: '' });
  expect(deleted.statusCode).toBe(200);
  expect(deleted.json().deleted).toBe(true);
  const empty = await app.inject({ method: 'POST', url: '/v1/leads', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: '' });
  expect(empty.statusCode).toBe(200);
  expect(empty.json()).toMatchObject({ leads: [], created: 0 });
  const broken = await app.inject({ method: 'POST', url: '/v1/leads', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: '{bad' });
  expect(broken.statusCode).toBe(400);
});

it('updates only the fields sent, keeps bad values out and labels them, and never refuses', async () => {
  const { app, post, get } = await setup();
  const [lead, other] = (await post([{ external_ref: 'a', name: 'Ali', company: 'ACME', suggested_language: 'ms', mobile_number: '0123456789', notes: 'first' },
    { external_ref: 'b', company: 'Other', mobile_number: '+60199999999' }])).json().leads;
  const patch = (id: string, payload: unknown, withAuth = true) => app.inject({ method: 'PATCH', url: `/v1/leads/${id}`, ...(withAuth ? { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } } : {}), payload: payload as object });
  expect((await patch(lead.lead_id, { status: 'called' }, false)).statusCode).toBe(401);
  expect((await patch('lead_missing', { status: 'called' })).json()).toEqual({ error: 'lead_not_found' });

  const called = (await patch(lead.lead_id, { status: 'no_answer', attempts: 1, last_call_id: 'call-1', last_outcome: 'ring_timeout', last_attempt_at: '2026-12-02T08:05:00Z' })).json();
  expect(called).toMatchObject({ status: 'no_answer', attempts: 1, last_call_id: 'call-1', last_outcome: 'ring_timeout', last_attempt_at: '2026-12-02T08:05:00Z',
    name: 'Ali', company: 'ACME', suggested_language: 'ms', notes: 'first', mobile_e164: '+60123456789', extra: null });
  expect(called.problems).toEqual(['mobile_number had no country code; Malaysia (+60) was assumed']);

  const bad = (await patch(lead.lead_id, { status: 'hot', attempts: 'many', max_attempts: 0, external_ref: 'b', lead_id: 'x', mystery: 7 })).json();
  expect(bad).toMatchObject({ lead_id: lead.lead_id, status: 'no_answer', attempts: 1, max_attempts: 3, external_ref: 'a', extra: { mystery: 7 } });
  expect(bad.problems).toEqual(expect.arrayContaining([
    'status "hot" is not a known status; kept no_answer', 'attempts was not a whole number from 0 to 1000; kept 1',
    'max_attempts was not a whole number from 1 to 50; kept 3', 'external_ref is already used by another lead; kept the old one']));

  const cleared = (await patch(lead.lead_id, { notes: null, email: 'not-an-email', mobile_number: other.mobile_number })).json();
  expect(cleared).toMatchObject({ notes: null, email: 'not-an-email', mobile_e164: '+60199999999', duplicate_of: other.lead_id });
  expect(cleared.problems).toEqual(expect.arrayContaining(['email does not look like an email address; kept as sent', `same mobile number as lead ${other.lead_id}; stored as a duplicate`]));
  expect((await patch(lead.lead_id, { mobile_number: '+60188888888' })).json().duplicate_of).toBeNull();
  expect((await patch(lead.lead_id, 'not an object' as unknown as object)).statusCode).toBeLessThan(500);
  expect((await get(`/v1/leads/${lead.lead_id}`)).json()).toMatchObject({ status: 'no_answer', mobile_e164: '+60188888888' });
  expect((await get(`/v1/leads/${other.lead_id}`)).json()).toMatchObject({ company: 'Other', status: 'new' });
});

it('maps a suggested language to the language a call is made in: Chinese stays, everything else is English', async () => {
  const { callLanguage } = await import('@voxdock/core');
  expect(['zh', 'ZH-CN', 'Chinese', 'Mandarin', '中文', ' 华语 '].map(callLanguage)).toEqual(Array(6).fill('zh'));
  expect(['ms', 'Malay', 'Bahasa Melayu', 'en', 'ta', 'xx'].map(callLanguage)).toEqual(Array(6).fill('en'));
  expect([undefined, null, '', '  '].map(callLanguage)).toEqual(Array(4).fill(null));
  // One call at a time is allowed, so each language gets its own server.
  const languageOf = async (language?: string) => {
    const { app, store } = await setup();
    const response = await app.inject({ method: 'POST', url: '/v1/visitor-calls', headers: { authorization: `Bearer ${token}` },
      payload: { request_ref: 'lang-1', phone: '+60123456789', company: 'ACME', ...(language === undefined ? {} : { language }) } });
    expect(response.statusCode).toBe(202);
    return store.visitorFor(response.json().call_id)?.language;
  };
  expect([await languageOf('ms'), await languageOf('zh'), await languageOf()]).toEqual(['en', 'zh', null]);
  // A language that is not text never rejects the call: it is called as before.
  expect(await languageOf(12345 as unknown as string)).toBe(null);
  expect(await languageOf('x'.repeat(500))).toBe('en');
});

it('reads common mobile number forms', () => {
  expect(normaliseMobile('+60123456789')).toEqual({ e164: '+60123456789', problem: null });
  expect(normaliseMobile('0060123456789')).toEqual({ e164: '+60123456789', problem: null });
  expect(normaliseMobile('(012) 345-6789').e164).toBe('+60123456789');
  expect(normaliseMobile('12345').e164).toBeNull();
});
