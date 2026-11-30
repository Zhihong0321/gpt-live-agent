import { expect, it } from 'vitest';
import { parseConfig } from '@voxdock/config';
import { CallStore } from '@voxdock/core';
import { createConsoleService } from './console-service.js';

const config = (targets: unknown[]) => parseConfig({
  calling: { enabled: true }, security: { control_token_file: 'c' }, live: { api_key_file: 'k' }, visitor_calls: {},
  channels: { whatsapp: { enabled: true, account_ref: 'wa-user001', endpoint: 'http://127.0.0.1:9', media_token_file: 'm' } },
  backend: { id: 'b', base_url: 'https://backend.invalid', request_token_file: 'r', event_signing_key_file: 's' }, targets,
});

it('a paused user with an outgoing-only WhatsApp (no receiving number) can resume', () => {
  const store = new CallStore(':memory:'); store.setPaused(true);
  const service = createConsoleService({ config: config([]), store, controlToken: 'x'.repeat(40), readyChannels: new Set(['whatsapp']), onCallCreated: async () => {} } as never);
  expect(service.settings().calling.resume_blocked_reason).toBeNull();
  expect(service.resume()).toEqual({ paused: false });
  expect(service.settings().calling).toMatchObject({ paused: false, accepting_calls: true, status: 'ready' });
  store.close();
});

it('still not ready when the WhatsApp link is not connected', () => {
  const store = new CallStore(':memory:');
  const service = createConsoleService({ config: config([]), store, controlToken: 'x'.repeat(40), readyChannels: new Set(), onCallCreated: async () => {} } as never);
  expect(service.settings().calling.resume_blocked_reason).toBe('adapter_not_ready');
  store.close();
});
