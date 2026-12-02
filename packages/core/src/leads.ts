import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { LEAD_STATUSES, type Lead, type LeadStatus } from "@voxdock/contracts";

// Leads are never refused for their content. A field that is wrong is kept as sent (or corrected) and the
// problem is written on the lead in `problems`, so the sender and the console can see and fix it.

const TEXT_LIMITS = {
  external_ref: 200, name: 400, company: 400, suggested_language: 80, address: 2000,
  mobile_number: 80, email: 320, call_script: 20_000, source: 200, notes: 4000,
} as const;
type TextField = keyof typeof TEXT_LIMITS;
const KNOWN = new Set<string>([...Object.keys(TEXT_LIMITS), "status", "attempts", "max_attempts"]);
const EXTRA_LIMIT = 8000;
const DEFAULT_MAX_ATTEMPTS = 3;

interface Row {
  id: string; external_ref: string | null; name: string | null; company: string | null; suggested_language: string | null;
  address: string | null; mobile_number: string | null; mobile_e164: string | null; email: string | null; call_script: string | null;
  status: string; attempts: number; max_attempts: number; last_attempt_at: string | null; next_attempt_at: string | null;
  last_call_id: string | null; last_outcome: string | null; source: string | null; notes: string | null; duplicate_of: string | null;
  extra: string | null; problems: string; created_at: string; updated_at: string;
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
}

function toLead(row: Row): Lead {
  const status = (LEAD_STATUSES as readonly string[]).includes(row.status) ? row.status as LeadStatus : "new";
  const problems = parseJson<unknown>(row.problems, []);
  return {
    lead_id: row.id, external_ref: row.external_ref, name: row.name, company: row.company, suggested_language: row.suggested_language,
    address: row.address, mobile_number: row.mobile_number, mobile_e164: row.mobile_e164, email: row.email, call_script: row.call_script,
    status, attempts: Number(row.attempts) || 0, max_attempts: Number(row.max_attempts) || DEFAULT_MAX_ATTEMPTS,
    last_attempt_at: row.last_attempt_at, next_attempt_at: row.next_attempt_at, last_call_id: row.last_call_id, last_outcome: row.last_outcome,
    source: row.source, notes: row.notes, duplicate_of: row.duplicate_of,
    extra: parseJson<Record<string, unknown> | null>(row.extra, null),
    problems: Array.isArray(problems) ? problems.map(String) : [],
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

/** Reads a number as an E.164 number. Malaysian local numbers (leading 0) get +60, and that is labeled. */
export function normaliseMobile(raw: string): { e164: string | null; problem: string | null } {
  const compact = raw.replace(/[\s\-().]/g, "");
  if (/^\+[1-9][0-9]{6,14}$/.test(compact)) return { e164: compact, problem: null };
  if (/^00[1-9][0-9]{6,14}$/.test(compact)) return { e164: `+${compact.slice(2)}`, problem: null };
  if (/^60[1-9][0-9]{7,10}$/.test(compact)) return { e164: `+${compact}`, problem: null };
  if (/^0[1-9][0-9]{7,10}$/.test(compact))
    return { e164: `+60${compact.slice(1)}`, problem: "mobile_number had no country code; Malaysia (+60) was assumed" };
  return { e164: null, problem: "mobile_number is not a phone number that can be called; kept as sent" };
}

interface Prepared {
  fields: Record<TextField, string | null>;
  mobile_e164: string | null;
  status: LeadStatus;
  attempts: number;
  max_attempts: number;
  extra: string | null;
  problems: string[];
}

function prepare(raw: unknown, position: number): Prepared {
  const problems: string[] = [];
  let input: Record<string, unknown>;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) input = raw as Record<string, unknown>;
  else {
    input = {};
    problems.push(`lead ${position + 1} was not an object; what was sent is kept in extra.value`);
  }
  const fields = {} as Record<TextField, string | null>;
  for (const key of Object.keys(TEXT_LIMITS) as TextField[]) {
    const value = input[key];
    let text: string | null = null;
    if (value === undefined || value === null) text = null;
    else if (typeof value === "string") text = value.trim();
    else if (typeof value === "number" || typeof value === "boolean") { text = String(value); problems.push(`${key} was not text; stored as text`); }
    else {
      try { text = JSON.stringify(value); } catch { text = String(value); }
      problems.push(`${key} was not text; stored as JSON text`);
    }
    if (text !== null && text.length > TEXT_LIMITS[key]) {
      text = text.slice(0, TEXT_LIMITS[key]);
      problems.push(`${key} was longer than ${TEXT_LIMITS[key]} characters; cut to fit`);
    }
    fields[key] = text === "" ? null : text;
  }

  let mobile_e164: string | null = null;
  if (fields.mobile_number) {
    const mobile = normaliseMobile(fields.mobile_number);
    mobile_e164 = mobile.e164;
    if (mobile.problem) problems.push(mobile.problem);
  } else problems.push("no mobile_number; this lead cannot be called until one is added");
  if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) problems.push("email does not look like an email address; kept as sent");
  if (!fields.name && !fields.company) problems.push("no name or company");

  let status: LeadStatus = "new";
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    const given = String(input.status).trim().toLowerCase();
    if ((LEAD_STATUSES as readonly string[]).includes(given)) status = given as LeadStatus;
    else problems.push(`status "${String(input.status).slice(0, 40)}" is not a known status; set to new`);
  }
  let attempts = 0;
  if (input.attempts !== undefined && input.attempts !== null) {
    const n = Number(input.attempts);
    if (Number.isInteger(n) && n >= 0 && n <= 1000) attempts = n;
    else problems.push("attempts was not a whole number from 0 to 1000; set to 0");
  }
  let max_attempts = DEFAULT_MAX_ATTEMPTS;
  if (input.max_attempts !== undefined && input.max_attempts !== null) {
    const n = Number(input.max_attempts);
    if (Number.isInteger(n) && n >= 1 && n <= 50) max_attempts = n;
    else problems.push(`max_attempts was not a whole number from 1 to 50; set to ${DEFAULT_MAX_ATTEMPTS}`);
  }

  const leftovers: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) if (!KNOWN.has(key)) leftovers[key] = value;
  if (!(raw && typeof raw === "object" && !Array.isArray(raw))) leftovers.value = raw ?? null;
  let extra: string | null = null;
  if (Object.keys(leftovers).length) {
    try { extra = JSON.stringify(leftovers); } catch { extra = null; problems.push("extra fields could not be read and were not kept"); }
    if (extra && extra.length > EXTRA_LIMIT) { extra = null; problems.push(`extra fields were larger than ${EXTRA_LIMIT} characters and were not kept`); }
  }
  return { fields, mobile_e164, status, attempts, max_attempts, extra, problems };
}

export type CallLanguage = "zh" | "en";

/**
 * The language a call is made in. The agent speaks Chinese or English, so Chinese stays Chinese and every other
 * language a lead is suggested (Malay included) is called in English. Nothing given means "as before": null.
 */
export function callLanguage(raw: unknown): CallLanguage | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  return /^(zh|cn|cmn|chinese|mandarin|中文|华语|華語|汉语|漢語)/i.test(raw.trim()) ? "zh" : "en";
}

/** The leads sent in a request body: one lead object, an array of leads, or `{ "leads": [...] }`. */
export function leadItems(body: unknown): unknown[] {
  if (body === undefined || body === null) return [];
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object" && Array.isArray((body as { leads?: unknown }).leads)) return (body as { leads: unknown[] }).leads;
  return [body];
}

export class LeadBook {
  constructor(private readonly db: Database.Database, private readonly now: () => Date) {}

  /** Stores every lead sent. A lead whose external_ref is already stored is returned as it is, not copied. */
  add(items: unknown[]): { leads: Lead[]; created: number; existing: number } {
    const leads: Lead[] = []; let created = 0; let existing = 0;
    const byRef = this.db.prepare("SELECT * FROM leads WHERE external_ref=?");
    const firstWithMobile = this.db.prepare("SELECT id FROM leads WHERE mobile_e164=? ORDER BY created_at, rowid LIMIT 1");
    const insert = this.db.prepare(`INSERT INTO leads (id,external_ref,name,company,suggested_language,address,mobile_number,mobile_e164,email,call_script,
      status,attempts,max_attempts,source,notes,duplicate_of,extra,problems,created_at,updated_at)
      VALUES (@id,@external_ref,@name,@company,@suggested_language,@address,@mobile_number,@mobile_e164,@email,@call_script,
      @status,@attempts,@max_attempts,@source,@notes,@duplicate_of,@extra,@problems,@created_at,@updated_at)`);
    const byId = this.db.prepare("SELECT * FROM leads WHERE id=?");
    this.db.transaction(() => {
      items.forEach((raw, position) => {
        const lead = prepare(raw, position);
        if (lead.fields.external_ref) {
          const previous = byRef.get(lead.fields.external_ref) as Row | undefined;
          if (previous) { leads.push(toLead(previous)); existing++; return; }
        }
        const duplicate = lead.mobile_e164 ? (firstWithMobile.get(lead.mobile_e164) as { id: string } | undefined) : undefined;
        if (duplicate) lead.problems.push(`same mobile number as lead ${duplicate.id}; stored as a duplicate`);
        const at = this.now().toISOString();
        const id = `lead_${randomUUID()}`;
        insert.run({ id, ...lead.fields, mobile_e164: lead.mobile_e164, status: lead.status, attempts: lead.attempts, max_attempts: lead.max_attempts,
          duplicate_of: duplicate?.id ?? null, extra: lead.extra, problems: JSON.stringify(lead.problems), created_at: at, updated_at: at });
        for (const problem of lead.problems) console.warn(`[leads] ${id}: ${problem}`);
        leads.push(toLead(byId.get(id) as Row)); created++;
      });
    })();
    return { leads, created, existing };
  }

  get(id: string): Lead | undefined {
    const row = this.db.prepare("SELECT * FROM leads WHERE id=?").get(id) as Row | undefined;
    return row ? toLead(row) : undefined;
  }

  /**
   * Changes the fields that were sent and keeps every other field as it is. A value that cannot be used is never
   * refused: the old value is kept (or the text is corrected) and the reason is written in the lead's `problems`.
   * `null` clears a field. Returns the lead after the change, or undefined when there is no such lead.
   */
  update(id: string, patch: unknown): Lead | undefined {
    const row = this.db.prepare("SELECT * FROM leads WHERE id=?").get(id) as Row | undefined;
    if (!row) return undefined;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) return toLead(row);
    const body = { ...(patch as Record<string, unknown>) };
    const notes: string[] = [];
    for (const key of ["lead_id", "created_at", "updated_at", "problems", "duplicate_of", "mobile_e164"]) delete body[key];

    // The calling record: set directly, never mixed into `extra`.
    const record: Record<"last_attempt_at" | "next_attempt_at" | "last_call_id" | "last_outcome", string | null> = {
      last_attempt_at: row.last_attempt_at, next_attempt_at: row.next_attempt_at, last_call_id: row.last_call_id, last_outcome: row.last_outcome,
    };
    for (const key of Object.keys(record) as (keyof typeof record)[]) {
      if (!(key in body)) continue;
      const value = body[key]; delete body[key];
      if (value === null || value === undefined || value === "") { record[key] = null; continue; }
      const text = typeof value === "string" ? value.trim() : String(value);
      record[key] = text.slice(0, 400);
      if (text.length > 400) notes.push(`${key} was longer than 400 characters; cut to fit`);
    }

    // Values that cannot be used keep what the lead already has.
    if ("status" in body && body.status !== null && body.status !== "" && !(LEAD_STATUSES as readonly string[]).includes(String(body.status).trim().toLowerCase())) {
      notes.push(`status "${String(body.status).slice(0, 40)}" is not a known status; kept ${row.status}`); delete body.status;
    }
    for (const [key, low, high] of [["attempts", 0, 1000], ["max_attempts", 1, 50]] as const) {
      if (!(key in body) || body[key] === null || body[key] === undefined) { delete body[key]; continue; }
      const n = Number(body[key]);
      if (!Number.isInteger(n) || n < low || n > high) { notes.push(`${key} was not a whole number from ${low} to ${high}; kept ${row[key]}`); delete body[key]; }
    }
    if (typeof body.external_ref === "string" && body.external_ref.trim() && body.external_ref.trim() !== row.external_ref) {
      const taken = this.db.prepare("SELECT id FROM leads WHERE external_ref=? AND id<>?").get(body.external_ref.trim(), id);
      if (taken) { notes.push("external_ref is already used by another lead; kept the old one"); delete body.external_ref; }
    }

    const merged: Record<string, unknown> = {
      external_ref: row.external_ref, name: row.name, company: row.company, suggested_language: row.suggested_language, address: row.address,
      mobile_number: row.mobile_number, email: row.email, call_script: row.call_script, source: row.source, notes: row.notes,
      status: row.status, attempts: row.attempts, max_attempts: row.max_attempts, ...parseJson<Record<string, unknown>>(row.extra, {}), ...body,
    };
    const lead = prepare(merged, 0);
    let duplicate_of = row.duplicate_of;
    if (lead.fields.mobile_number !== row.mobile_number) {
      duplicate_of = lead.mobile_e164
        ? (this.db.prepare("SELECT id FROM leads WHERE mobile_e164=? AND id<>? ORDER BY created_at, rowid LIMIT 1").get(lead.mobile_e164, id) as { id: string } | undefined)?.id ?? null
        : null;
    }
    const problems = [...lead.problems, ...(duplicate_of ? [`same mobile number as lead ${duplicate_of}; stored as a duplicate`] : []), ...notes];
    this.db.prepare(`UPDATE leads SET external_ref=@external_ref,name=@name,company=@company,suggested_language=@suggested_language,address=@address,
      mobile_number=@mobile_number,mobile_e164=@mobile_e164,email=@email,call_script=@call_script,status=@status,attempts=@attempts,max_attempts=@max_attempts,
      last_attempt_at=@last_attempt_at,next_attempt_at=@next_attempt_at,last_call_id=@last_call_id,last_outcome=@last_outcome,source=@source,notes=@notes,
      duplicate_of=@duplicate_of,extra=@extra,problems=@problems,updated_at=@updated_at WHERE id=@id`)
      .run({ id, ...lead.fields, mobile_e164: lead.mobile_e164, status: lead.status, attempts: lead.attempts, max_attempts: lead.max_attempts, ...record,
        duplicate_of, extra: lead.extra, problems: JSON.stringify(problems), updated_at: this.now().toISOString() });
    return this.get(id);
  }

  /** Deletes one lead for good and returns it as it was, or undefined when there is no such lead. */
  remove(id: string): Lead | undefined {
    const lead = this.get(id);
    if (lead) this.db.prepare("DELETE FROM leads WHERE id=?").run(id);
    return lead;
  }

  /** Newest first. `before` is the lead_id of the last lead on the previous page. */
  list(query: { status?: string; limit?: number; before?: string } = {}): { leads: Lead[]; next_before: string | null } {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 100) || 100, 1), 500);
    const anchor = query.before ? this.db.prepare("SELECT rowid AS r FROM leads WHERE id=?").get(query.before) as { r: number } | undefined : undefined;
    const where: string[] = []; const params: unknown[] = [];
    if (query.status) { where.push("status=?"); params.push(query.status); }
    if (anchor) { where.push("rowid<?"); params.push(anchor.r); }
    const rows = this.db.prepare(`SELECT * FROM leads ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY rowid DESC LIMIT ?`)
      .all(...params, limit + 1) as Row[];
    const page = rows.slice(0, limit).map(toLead);
    return { leads: page, next_before: rows.length > limit ? page.at(-1)!.lead_id : null };
  }
}
