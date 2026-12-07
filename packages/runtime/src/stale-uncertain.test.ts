import { test, expect, vi } from 'vitest';
import { CallStore } from '@voxdock/core';
import { parseConfig } from '@voxdock/config';
import type { BackendContext } from '@voxdock/contracts';
import { createRuntime, type VoiceEvents } from './index.js';

// ring 1 s + longest call 2 s + 120 s margin = 123 s; the check runs every 30 s, so 150 s is past it.
const config = () => parseConfig({
  calling: { enabled: true, ring_timeout_seconds: 1, max_call_seconds: 2 },
  security: { control_token_file: 'control.key' },
  channels: { telegram: { enabled: true, account_ref: 'owner', api_id_env: 'TG_APP', api_hash_file: 'app.key', session_file: 'session' } },
  targets: [{ id: 'self', channel: 'telegram', account_ref: 'owner', peer_id_env: 'TG_PEER', principal_ref: 'owner', enabled: true }],
  live: { api_key_file: 'live.key' },
  backend: { id: 'business', base_url: 'https://backend.invalid', request_token_file: 'backend.key', event_signing_key_file: 'signing.key' },
});
const facts: BackendContext = { context_revision: 1, obsolete: false, purpose: 'Check', facts: [], language: 'en' };
const request = (store: CallStore, key: string) => store.createCall('client', key, { target_id: 'self', correlation_ref: `task:${key}`, context_ref: `task:${key}`, expires_at: new Date(Date.now() + 200000).toISOString() }, { enabled: true, allowedTargets: new Set(['self']), maxTtlSeconds: 300 }).call;

async function setup() {
  vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {});
  const store = new CallStore(':memory:');
  const events: VoiceEvents[] = [];
  const drivers: Array<{ dial: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
  const voice = vi.fn(async (_target: unknown, _peer: string, callbacks: VoiceEvents) => {
    events.push(callbacks); const n = drivers.length;
    const d = { rate: 48000 as const, frameMs: 10 as const, dial: vi.fn(async () => `provider-${n}`), accept: vi.fn(), reject: vi.fn(async () => {}), end: vi.fn(async () => {}), writeAudio: vi.fn(async () => {}), close: vi.fn(async () => {}) };
    drivers.push(d); return d;
  });
  const runtime = await createRuntime({ config: config(), store }, {
    backend: { context: vi.fn(async () => facts), delegate: vi.fn(), deliverEvent: vi.fn(async () => {}) },
    voice, live: vi.fn(), environment: () => '123',
  });
  return { store, runtime, events, drivers, voice, async close() { await runtime.close(); store.close(); vi.useRealTimers(); vi.restoreAllMocks(); } };
}

test('a call stuck as uncertain is closed as unconfirmed after the longest possible call, and calling goes on', async () => {
  const f = await setup();
  try {
    const call = request(f.store, 'one'); await f.runtime.onCallCreated(call);
    f.events[0]!.state('provider-0', 'uncertain'); await vi.advanceTimersByTimeAsync(10);
    expect(f.store.getCall(call.call_id).state).toBe('uncertain');
    expect(() => request(f.store, 'blocked')).toThrow('call_capacity');

    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.store.getCall(call.call_id).state).toBe('uncertain'); // still young: left alone

    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.store.getCall(call.call_id)).toMatchObject({ state: 'ended', reason: 'auto_closed_unconfirmed' });
    expect(f.drivers[0]!.close).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.voice).toHaveBeenCalledTimes(2); // the link was reconnected and checked again
    expect(f.runtime.readyChannels.has('telegram')).toBe(true);

    const next = request(f.store, 'two'); await f.runtime.onCallCreated(next);
    expect(f.drivers[1]!.dial).toHaveBeenCalledOnce();
    expect(f.drivers[0]!.dial).toHaveBeenCalledOnce(); // the first lead is never redialled
    expect(f.store.getCall(next.call_id).state).toBe('dialing');
  } finally { await f.close(); }
});

test('an old uncertain call left over from before a restart is closed as unconfirmed', async () => {
  const f = await setup();
  try {
    const call = request(f.store, 'old');
    f.store.transition(call.call_id, 'dialing'); f.store.recover();
    expect(f.store.getCall(call.call_id)).toMatchObject({ state: 'uncertain', reason: 'restart_requires_reconciliation' });
    await vi.advanceTimersByTimeAsync(150_000);
    expect(f.store.getCall(call.call_id)).toMatchObject({ state: 'ended', reason: 'auto_closed_unconfirmed' });
    expect(f.drivers[0]!.close).not.toHaveBeenCalled(); // not tied to the running link: the link stays up
    expect(f.runtime.readyChannels.has('telegram')).toBe(true);
  } finally { await f.close(); }
});
