import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { runMaintenance } from '../../../scripts/maintenance.mjs';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'maint-')); dirs.push(d); return d; };
const ID = 'a75b7708-49f0-436d-a5b0-c3fceeaf103e';

it('does nothing without a maintenance file', () => {
  const runs: string[][] = [];
  expect(runMaintenance(dir(), 'cfg', { log: () => {}, run: (_c: string, a: string[]) => { runs.push(a); return ''; } })).toEqual([]);
  expect(runs).toEqual([]);
});

it('confirms only the listed calls, then resumes, logs each step and never runs twice', () => {
  const d = dir();
  writeFileSync(join(d, 'maintenance.json'), JSON.stringify({ confirm_ended: [ID, 'not-an-id'], resume: true, confirmed_by: 'owner' }));
  const runs: string[][] = []; const logs: string[] = [];
  const results = runMaintenance(d, '/data/railway.config.json', { log: (l: string) => logs.push(l), run: (_c: string, a: string[]) => { runs.push(a.slice(3)); return '{"ok":true}'; } });
  expect(runs).toEqual([['reconcile', ID, '--confirm-ended', '--config', '/data/railway.config.json'], ['resume', '--config', '/data/railway.config.json']]);
  expect(results.map((r: { step: string; ok: boolean }) => [r.step, r.ok])).toEqual([[`confirm ended ${ID}`, true], ['confirm ended not-an-id', false], ['resume calling', true]]);
  expect(existsSync(join(d, 'maintenance.json'))).toBe(false);
  expect(readdirSync(d).some(f => f.startsWith('maintenance.done-'))).toBe(true);
  expect(logs[0]).toContain('confirmed by owner');
  expect(runMaintenance(d, 'cfg', { log: () => {}, run: () => { throw new Error('must not run'); } })).toEqual([]);
});

it('a failing command is logged and the rest still runs; start-up is never stopped', () => {
  const d = dir();
  writeFileSync(join(d, 'maintenance.json'), JSON.stringify({ confirm_ended: [ID], resume: true }));
  const results = runMaintenance(d, 'cfg', { log: () => {}, run: (_c: string, a: string[]) => { if (a.includes('reconcile')) throw Object.assign(new Error('x'), { stderr: 'lock held' }); return '{}'; } });
  expect(results).toMatchObject([{ step: `confirm ended ${ID}`, ok: false, detail: 'lock held' }, { step: 'resume calling', ok: true }]);
});

it('a broken file is logged and set aside', () => {
  const d = dir(); writeFileSync(join(d, 'maintenance.json'), '{broken');
  const results = runMaintenance(d, 'cfg', { log: () => {}, run: () => '' });
  expect(results[0]).toMatchObject({ step: 'read maintenance.json', ok: false });
  expect(existsSync(join(d, 'maintenance.json'))).toBe(false);
});
