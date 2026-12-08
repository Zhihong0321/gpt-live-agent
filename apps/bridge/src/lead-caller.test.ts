import { test, expect } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { openWindow, restMs, pickLead } from '../../../scripts/lead-caller.mjs';

const schedule = { timezone: 'Asia/Kuala_Lumpur', windows: [['10:00', '12:00'], ['13:00', '17:30']] };
const at = (time: string) => new Date(`2026-12-08T${time}:00+08:00`);

test('calls start only inside the daily windows (Malaysia time)', () => {
  expect(openWindow(at('09:59'), schedule)).toBeUndefined();
  expect(openWindow(at('10:00'), schedule)).toEqual({ endsInMs: 120 * 60000 });
  expect(openWindow(at('11:59'), schedule)).toEqual({ endsInMs: 60000 });
  expect(openWindow(at('12:00'), schedule)).toBeUndefined();
  expect(openWindow(at('12:30'), schedule)).toBeUndefined();
  expect(openWindow(at('13:00'), schedule)).toBeTruthy();
  expect(openWindow(at('17:29'), schedule)).toBeTruthy();
  expect(openWindow(at('17:30'), schedule)).toBeUndefined();
  expect(openWindow(at('23:00'), schedule)).toBeUndefined();
});

test('a broken schedule never throws: bad windows are skipped', () => {
  expect(openWindow(at('10:30'), { windows: [['x', 'y'], null, ['10:00', '11:00']] })).toBeTruthy();
  expect(openWindow(at('10:30'), undefined)).toBeUndefined();
  expect(openWindow(at('10:30'), { timezone: 'Not/AZone', windows: [['10:00', '11:00']] })).toBeTruthy();
});

test('rest is 4 to 8 minutes by default and follows rest_seconds', () => {
  expect(restMs({}, () => 0)).toBe(240000);
  expect(restMs({}, () => 1)).toBe(480000);
  expect(restMs({ rest_seconds: [300, 360] }, () => 0.5)).toBe(330000);
  expect(restMs({ rest_seconds: ['bad'] }, () => 0)).toBe(240000);
});

test('each lead is picked once: only new, untried leads whose number and call were not used before', () => {
  const leads = [
    { lead_id: 'lead_aaa', status: 'called', attempts: 1, mobile_e164: '+601', created_at: '1' },
    { lead_id: 'lead_bbb', status: 'new', mobile_e164: '+601', created_at: '2' },
    { lead_id: 'lead_ccc', status: 'new', mobile_e164: '+603', created_at: '3' },
    { lead_id: 'lead_ddd', status: 'new', mobile_e164: '+604', created_at: '4' },
    { lead_id: 'lead_eee', status: 'new', created_at: '0' },
  ];
  expect(pickLead(leads, []).lead_id).toBe('lead_ccc');
  expect(pickLead(leads, ['lead:admin:lead_ccc:a1']).lead_id).toBe('lead_ddd');
  expect(pickLead(leads, [], new Set(['lead_ccc', 'lead_ddd']))).toBeUndefined();
  expect(pickLead(null, null)).toBeUndefined();
});
