import { afterEach, expect, it } from 'vitest';
import { parseConfig } from '@voxdock/config';
import { CallStore, normaliseMobile } from '@voxdock/core';
import { createBridgeServer } from './server.js';

const now = new Date('2026-12-02T08:00:00Z');
const token = 'control-test-token-with-at-least-32-characters';
const config = () => parseConfig({
  security: { control_token_file: 'unused-test-reference' },
  calling: { enabled: true },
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

it('reads common mobile number forms', () => {
  expect(normaliseMobile('+60123456789')).toEqual({ e164: '+60123456789', problem: null });
  expect(normaliseMobile('0060123456789')).toEqual({ e164: '+60123456789', problem: null });
  expect(normaliseMobile('(012) 345-6789').e164).toBe('+60123456789');
  expect(normaliseMobile('12345').e164).toBeNull();
});
