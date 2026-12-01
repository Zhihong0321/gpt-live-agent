// Admin only. Prints a user's private MCP link for the Claude app (web/mobile connectors), making it if needed.
// Run on the server (Railway SSH):
//   node scripts/mcp-link.mjs <id>            show (or make) the link
//   node scripts/mcp-link.mjs <id> --change   make a new link; the old one stops working at once
// The link is the login: anyone who has it can use that user's tools. Send it privately.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { MAIN, TENANT_ID, tenantDir } from './tenants.mjs';

const [id, flag] = process.argv.slice(2);
const data = process.env.VOXDOCK_DATA_DIR || '/data';
if (!id || !TENANT_ID.test(id)) { console.error('Usage: node scripts/mcp-link.mjs <id> [--change]'); process.exit(2); }
const dir = id === MAIN ? data : tenantDir(data, id);
if (!existsSync(dir)) { console.error(`No user "${id}" (folder ${dir} not found).`); process.exit(1); }
const file = join(dir, 'mcp-link-key');
let key = '';
try { key = readFileSync(file, 'utf8').trim(); } catch { /* none yet */ }
const made = flag === '--change' || key.length < 32;
if (made) { key = randomBytes(32).toString('base64url'); writeFileSync(file, `${key}\n`, { mode: 0o600 }); }
const origin = process.env.VOXDOCK_PUBLIC_ORIGIN || (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '<your-domain>');
console.log(`${made ? (flag === '--change' ? 'New link made; the old one no longer works.' : 'Link made.') : 'Current link:'}
${origin}/u/${id}/mcp/${key}
Claude app: Settings → Connectors → Add custom connector → paste this link (no sign-in). Keep it private.`);
