// A lead is a person to call: the details someone sent in, plus what VoxDock needs to call them.
// A bad field never rejects the lead: it is kept (or corrected) and written in `problems`.

export const LEAD_STATUSES = [
  'new', 'queued', 'calling', 'called', 'no_answer', 'callback',
  'interested', 'not_interested', 'do_not_call', 'failed',
] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** The fields a sender may set when posting a lead. Every field is optional. */
export interface LeadInput {
  external_ref?: string;
  name?: string;
  company?: string;
  suggested_language?: string;
  address?: string;
  mobile_number?: string;
  email?: string;
  call_script?: string;
  status?: string;
  attempts?: number;
  max_attempts?: number;
  source?: string;
  notes?: string;
}

export interface Lead {
  lead_id: string;
  /** The sender's own id for this lead; posting the same one again returns this lead instead of a copy. */
  external_ref: string | null;
  name: string | null;
  company: string | null;
  suggested_language: string | null;
  address: string | null;
  /** The number exactly as it was sent. */
  mobile_number: string | null;
  /** The number in E.164 (`+60123456789`), or null when it could not be read. */
  mobile_e164: string | null;
  email: string | null;
  /** Text the voice agent uses for this lead's call; null means the normal agent prompt. */
  call_script: string | null;
  status: LeadStatus;
  /** Number of call tries made so far. */
  attempts: number;
  max_attempts: number;
  last_attempt_at: string | null;
  next_attempt_at: string | null;
  last_call_id: string | null;
  last_outcome: string | null;
  source: string | null;
  notes: string | null;
  /** Earlier lead with the same mobile number, when there is one. */
  duplicate_of: string | null;
  /** Fields sent that the lead has no place for, kept as sent. */
  extra: Record<string, unknown> | null;
  /** What was wrong with the data as sent and what was done about it. Empty when nothing was wrong. */
  problems: string[];
  created_at: string;
  updated_at: string;
}
