// One-time operator maintenance, run by railway-start.mjs before the main bridge starts (the store must be
// offline for these commands). It runs only when /data/maintenance.json exists, does only what that file
// lists, logs every result, then renames the file so it never runs twice. Any failure is logged and the
// service starts normally anyway.
//   { "confirm_ended": ["<call id>", ...], "resume": true, "confirmed_by": "...", "why": "..." }
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const CALL_ID = /^[0-9a-f-]{36}$/;
const cli = (args, run) => run('node', ['--import', 'tsx', 'apps/bridge/src/cli.ts', ...args], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });

export function runMaintenance(data, configPath, { log = console.error, run = execFileSync, now = () => new Date() } = {}) {
  const file = join(data, 'maintenance.json');
  if (!existsSync(file)) return [];
  const results = [];
  const record = (step, ok, detail) => { results.push({ step, ok, detail }); log(`maintenance: ${step}: ${ok ? 'done' : 'PROBLEM'} ${String(detail ?? '').trim().slice(0, 300)}`); };
  let task;
  try { task = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { record('read maintenance.json', false, error?.message ?? error); }
  if (task) {
    log(`maintenance: starting (confirmed by ${task.confirmed_by ?? 'unknown'}; ${task.why ?? 'no reason given'})`);
    for (const id of Array.isArray(task.confirm_ended) ? task.confirm_ended : []) {
      if (typeof id !== 'string' || !CALL_ID.test(id)) { record(`confirm ended ${String(id).slice(0, 40)}`, false, 'not a call id, skipped'); continue; }
      try { record(`confirm ended ${id}`, true, cli(['reconcile', id, '--confirm-ended', '--config', configPath], run)); }
      catch (error) { record(`confirm ended ${id}`, false, error?.stderr || error?.stdout || error?.message); }
    }
    if (task.resume === true) {
      try { record('resume calling', true, cli(['resume', '--config', configPath], run)); }
      catch (error) { record('resume calling', false, error?.stderr || error?.stdout || error?.message); }
    }
  }
  try { renameSync(file, join(data, `maintenance.done-${now().toISOString().replace(/[:.]/g, '-')}.json`)); }
  catch (error) { record('mark maintenance as done', false, error?.message ?? error); }
  return results;
}
