import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BackendClient, OutboxWorker } from '@voxdock/backend';
import type { BridgeConfig } from '@voxdock/config';
import type { CallStore } from '@voxdock/core';
import type { BackendContext, CallStatus, Channel, Delegation, DelegationResult, TranscriptFragment } from '@voxdock/contracts';
import { LiveClient, createOpenAITransport, createElevenLabsTransport, type LiveEvent } from '@voxdock/live';
import { CallAudio } from './audio.js';
import { ClosingDetector } from './closing.js';
import { deadline } from './deadline.js';
import { liveSessionSettings } from './live-settings.js';
import { callDates } from './working-day.js';
import { createTelegramProcess } from './telegram-process.js';
import { createWhatsAppDriver } from './whatsapp.js';
import { DialRejected } from './types.js';
import type { Runtime, RuntimeBackend, RuntimeDependencies, RuntimeLive, TargetConfig, VoiceDriver, VoiceEvents } from './types.js';
export type { Runtime, RuntimeDependencies, VoiceDriver, VoiceEvents } from './types.js';

interface Route { target: TargetConfig; peerId: string; voice: VoiceDriver; }
interface Active {
  callId: string; route: Route; providerRef?: string; controller: AbortController;
  context: BackendContext; revision: number; seq: number; fragments: TranscriptFragment[];
  delegations: Map<string, { offset: number; timer?: ReturnType<typeof setTimeout> }>;
  managedDelegations: Map<string, { revision: number; resultRevision: number; responses: Set<string> }>;
  results: Set<string>; live?: RuntimeLive; sessionId?: string; audio?: CallAudio;
  mediaReady: boolean; startingLive: boolean; greetingStarted: boolean; greeted: boolean; stopping: boolean;
  ringTimer?: ReturnType<typeof setTimeout>; durationTimer?: ReturnType<typeof setTimeout>; warningTimer?: ReturnType<typeof setTimeout>;
  finalTimer?: ReturnType<typeof setTimeout>; liveFinalized: boolean;
  finalized?: Promise<void>; resolveFinalized?: () => void;
  transcriptIds: Set<string>;
  closing?: ClosingDetector;
  /** Ends the pause before the opening early, when the callee speaks first. */
  openingWait?: (() => void) | undefined;
}
function chunks(text: string, maxBytes = 450): string[] {
  const result: string[] = []; let part = '';
  for (const char of text) { if (Buffer.byteLength(part + char) > maxBytes) { result.push(part); part = ''; } part += char; }
  if (part) result.push(part); return result;
}

/** What the agent knows about a website visitor who asked for this call. The visitor typed these words, so they are data. */
function visitorContext(visitor: { name: string | null; company: string | null; request_ref?: string; language?: 'zh' | 'en' | null }): BackendContext {
  const language = visitor.language ?? 'zh';
  const englishFact = language === 'en'
    ? ['Call language: English. Say your opening lines in English from your first word (the English version of the opening and permission sequence). If the callee answers in Chinese, switch to Chinese.']
    : [];
  // A lead from the operator's own list (call link): we call them first; they never asked for this call.
  if (visitor.request_ref?.startsWith('lead:')) return {
    context_revision: 1, obsolete: false, language,
    purpose: 'A business lead found on Google Maps. We are calling them first; they did not request this call and did not leave details on any website. Follow the normal opening.',
    facts: [
      ...(visitor.name ? [`Contact name: ${visitor.name}`] : []),
      ...(visitor.company ? [`Company: ${visitor.company}`] : []),
      'You are calling their WhatsApp number (phone in this data); you already have it.',
      ...englishFact,
    ],
  };
  return {
    context_revision: 1, obsolete: false, language,
    purpose: 'A visitor on the Eternalgy website asked our AI agent to call them on WhatsApp. They requested this call themselves just now.',
    facts: [
      ...(visitor.name ? [`Visitor name (as typed on the form): ${visitor.name}`] : []),
      ...(visitor.company ? [`Visitor company (as typed on the form): ${visitor.company}`] : []),
      'You are calling their WhatsApp number (phone in this data); you already have it.',
      ...englishFact,
    ],
  };
}

/** Owns transient call resources; all admission and event state stays in the durable store. */
export async function createRuntime(options: { config: BridgeConfig; store: CallStore; configDirectory?: string; pickElevenLabs?: (agentId: string, primaryKey: string) => { apiKey: string; agentId: string } }, dependencies: RuntimeDependencies = {}): Promise<Runtime> {
  const { config, store } = options;
  const readyChannels = new Set<Channel>();
  const routes = new Map<string, Route>();
  let active: Active | undefined;
  let closing = false;
  let disposed = false;
  const finalizing = new Set<Active>();
  const directory = options.configDirectory ?? process.cwd();
  const secret = dependencies.secret ?? (async file => (await readFile(file, 'utf8')).trim());
  const env = dependencies.environment ?? (name => process.env[name]);
  const file = (name: string) => resolve(directory, name);
  let backend: RuntimeBackend | undefined = dependencies.backend;
  let apiKey = '';
  if (config.calling.enabled) {
    if (!backend && config.backend) backend = new BackendClient({ baseUrl: config.backend.base_url,
      requestToken: await secret(file(config.backend.request_token_file)), eventSigningKey: await secret(file(config.backend.event_signing_key_file)), timeoutMs: config.backend.ack_timeout_ms });
    if (!dependencies.live && config.live.api_key_file) apiKey = await secret(file(config.live.api_key_file));
  }
  const liveFactory = dependencies.live ?? ((settings, emit) => {
    const rate = settings.rate === 16000 ? 16000 : 24000;
    const agentId = config.live.elevenlabs?.agent_ids[rate === 16000 ? 'whatsapp' : 'telegram'];
    // A configured ElevenLabs agent replaces GPT-Live for that channel.
    if (!agentId) return new LiveClient(createOpenAITransport(apiKey), settings, emit);
    // The key pool may move a new call to another ElevenLabs account (its copy of this agent). Any problem: key 1 and this agent.
    let chosen = { apiKey, agentId };
    try { const picked = options.pickElevenLabs?.(agentId, apiKey); if (picked?.apiKey && picked.agentId) chosen = { apiKey: picked.apiKey, agentId: picked.agentId }; } catch { /* key 1 */ }
    return new LiveClient(createElevenLabsTransport({ apiKey: chosen.apiKey, agentId: chosen.agentId, rate }), settings, emit);
  });
  const openingDelayMs = Math.max(0, dependencies.openingDelayMs ?? 1500);
  const current = (a: Active) => active === a && !closing;
  function safeTransition(a: Active, state: CallStatus['state'], patch: Parameters<CallStore['transition']>[2] = {}): void {
    const previous = store.getCall(a.callId);
    if (previous.state === 'ended') return;
    const order = ['requested', 'dialing', 'ringing', 'connected', 'ending', 'uncertain'];
    if (state !== 'ended' && previous.state !== state && order.indexOf(state) < order.indexOf(previous.state)) return;
    try { store.transition(a.callId, state, patch); } catch { /* Late provider events cannot undo durable state. */ }
  }
  function clearMedia(a: Active): void {
    a.closing?.close(); delete a.closing;
    a.audio?.close(); delete a.audio;
    clearTimeout(a.ringTimer); clearTimeout(a.durationTimer); clearTimeout(a.warningTimer);
    for (const item of a.delegations.values()) clearTimeout(item.timer);
    a.controller.abort();
  }
  function finishLive(a: Active): void {
    if (!a.live || a.liveFinalized) return;
    a.finalTimer ??= setTimeout(() => { if (!a.liveFinalized) {
      a.liveFinalized = true; store.settleUsage(a.callId); a.resolveFinalized?.(); finalizing.delete(a);
    } }, 16000);
    a.live.close();
  }
  async function stop(a: Active, reason: string, uncertain = false): Promise<void> {
    if (a.stopping) return;
    a.stopping = true; clearMedia(a); finishLive(a);
    const call = store.getCall(a.callId);
    if (call.state !== 'ended') safeTransition(a, uncertain ? 'uncertain' : 'ending', { reason });
    if (!a.providerRef) {
      // Once dialing was committed, absence of a returned reference is not proof of no call.
      if (call.state === 'requested') safeTransition(a, 'ended', { reason });
      else safeTransition(a, 'uncertain', { reason });
      if (!a.live) store.settleUsage(a.callId, call.state === 'requested' ? 0 : undefined);
      return;
    }
    try {
      await deadline(a.route.voice.end(a.providerRef), 5000);
    } catch { safeTransition(a, 'uncertain', { reason: uncertain ? reason : 'platform_cleanup_unknown' }); }
    if (store.getCall(a.callId).state !== 'ended') safeTransition(a, 'uncertain', { reason: uncertain ? reason : 'platform_end_unconfirmed' });
    if (!a.live) store.settleUsage(a.callId, 0);
  }
  async function beginLive(a: Active): Promise<void> {
    if (!current(a) || a.stopping || a.startingLive || !a.mediaReady || !a.providerRef || store.getCall(a.callId).state !== 'connected') return;
    a.startingLive = true;
    try {
      a.live = liveFactory(liveSessionSettings(config.live, a.route.target.channel), event => liveEvent(a, event));
      a.finalized = new Promise(resolve => { a.resolveFinalized = resolve; }); finalizing.add(a);
      a.live.start();
    } catch { await stop(a, 'live_start_failed'); }
  }
  async function openingContext(call: CallStatus, route: Route, phase: 'before_dial' | 'before_greeting'): Promise<BackendContext> {
    if (route.target.id === 'visitor') {
      const visitor = store.visitorFor(call.call_id);
      if (!visitor) throw new Error('Visitor call has no visitor record');
      return visitorContext(visitor);
    }
    return backend!.context(call, route.target.principal_ref, phase);
  }
  /** The WhatsApp number this call rang, so the agent knows it already has the owner's number. Never throws. */
  function calledNumber(a: Active): { phone?: string } {
    try {
      const raw = a.route.target.id === 'visitor' ? store.visitorFor(a.callId)?.phone : a.route.target.channel === 'whatsapp' ? a.route.peerId : undefined;
      const digits = (raw ?? '').replace(/[^0-9]/g, '');
      return digits ? { phone: `+${digits}` } : {};
    } catch { return {}; }
  }
  async function greet(a: Active): Promise<void> {
    if (!current(a) || a.stopping || a.greetingStarted || !a.live || !a.providerRef) return;
    a.greetingStarted = true; // Attempt at most once; an unknown append outcome is never replayed.
    try {
      const context = await openingContext(store.getCall(a.callId), a.route, 'before_greeting');
      if (!current(a) || a.stopping || store.getCall(a.callId).state !== 'connected') return;
      a.context = context;
      if (context.obsolete) {
        a.live.instructions(config.live.greeting_enabled
          ? 'Identify yourself as an AI assistant and say the notification is no longer current. Do not report old task details.'
          : 'The notification is no longer current. Wait for the caller; do not report old task details.');
        a.greeted = true; return;
      }
      // Only a visitor/lead call that was given a language changes it; every other call keeps the configured one.
      const callLanguage = a.route.target.id === 'visitor' ? store.visitorFor(a.callId)?.language ?? null : null;
      const facts = JSON.stringify({ purpose: context.purpose, facts: context.facts, language: callLanguage ?? config.live.language, ...calledNumber(a), ...callDates(new Date()) });
      if (Buffer.byteLength(facts) > 8000) throw new Error('Context exceeds bounded spoken briefing');
      for (const part of chunks(facts)) a.live.thinking(`Business context data: ${part}`);
      // Give the callee time to lift the phone to their ear; speak at once if they say hello first.
      if (config.live.greeting_enabled && openingDelayMs > 0) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { a.openingWait = undefined; resolve(); }, openingDelayMs);
          a.openingWait = () => { clearTimeout(timer); a.openingWait = undefined; resolve(); };
        });
        if (!current(a) || a.stopping || !a.live) return;
      }
      if (config.live.greeting_enabled && callLanguage === 'en') a.live.instructions('Begin the call now in English, even though your original instructions are written in Chinese: say the opening and permission sequence in English. If the callee replies in Chinese, switch to Chinese. If no opening sequence was specified, introduce yourself as an AI assistant, state the purpose briefly, and listen.');
      else if (config.live.greeting_enabled) a.live.instructions('Begin the call now in the configured language. Follow the opening and permission sequence in your original instructions. If no opening sequence was specified, introduce yourself as an AI assistant, state the purpose briefly, and listen.');
      a.greeted = true;
    } catch { await stop(a, 'opening_context_failed'); }
  }
  function transcript(a: Active, event: Extract<LiveEvent, { type: 'transcript' }>): void {
    if (!a.sessionId || a.stopping || !event.delta) return;
    if (event.eventId) { if (a.transcriptIds.has(event.eventId)) return; a.transcriptIds.add(event.eventId); }
    if (event.speaker === 'assistant') a.closing?.transcript(event.delta);
    else a.openingWait?.();
    if (event.delta.length > 16000) { void stop(a, 'transcript_capacity'); return; }
    // Bound the in-memory delegation window without ending longer calls.
    // The separately configured transcript store retains the full record.
    if (a.fragments.length >= 500) a.fragments.shift();
    a.revision++;
    const fragment: TranscriptFragment = { id: randomUUID(), session_id: a.sessionId, speaker: event.speaker,
      seq: a.seq++, start_ms: Math.floor(event.startMs), end_ms: Math.floor(event.endMs), text: event.delta, final: false, context_revision: a.revision };
    a.fragments.push(fragment); store.appendTranscript(a.callId, fragment);
    for (const [id, item] of a.delegations) if (fragment.end_ms <= item.offset) scheduleDelegation(a, id, item.offset);
  }
  function scheduleDelegation(a: Active, id: string, offset: number): void {
    if (a.stopping || !current(a)) return;
    const item = a.delegations.get(id) ?? { offset };
    clearTimeout(item.timer);
    item.timer = setTimeout(() => { void delegate(a, id, offset); }, 100);
    a.delegations.set(id, item);
  }
  async function delegate(a: Active, id: string, offset: number): Promise<void> {
    if (!current(a) || a.stopping || store.getCall(a.callId).state !== 'connected') return;
    const fragments = a.fragments.filter(fragment => fragment.end_ms <= offset);
    const delegation: Delegation = { delegation_id: id, call_id: a.callId, principal_ref: a.route.target.principal_ref,
      context_revision: a.revision, occurred_at: new Date().toISOString(), fragments, completeness: 'partial' };
    try {
      const saved = store.recordDelegation(delegation);
      if (saved.replayed) return;
      const result = await backend!.delegate(delegation);
      if (disposed) return;
      const record = store.recordResult(result);
      if (!record.replayed && record.playback_status === 'eligible') await onResult(result);
    } catch {
      if (current(a) && !a.stopping && a.live) {
        try { a.live.commentary('The backend receipt is unavailable. The request outcome is unknown; do not claim it failed or automatically submit it again.', id); }
        catch { void stop(a, 'delegation_reporting_failed'); }
      }
    }
  }
  function recordManagedDelegation(a: Active, id: string, offset: number): void {
    if (a.managedDelegations.has(id)) return;
    store.recordDelegation({ delegation_id: id, call_id: a.callId, principal_ref: a.route.target.principal_ref,
      context_revision: a.revision, occurred_at: new Date().toISOString(),
      fragments: a.fragments.filter(fragment => fragment.end_ms <= offset), completeness: 'partial' });
    a.managedDelegations.set(id, { revision: a.revision, resultRevision: 0, responses: new Set() });
  }
  function recordManagedResult(a: Active, event: Extract<LiveEvent, { type: 'managedResponse' }>): void {
    const delegation = a.managedDelegations.get(event.delegationId);
    if (!delegation || delegation.responses.has(event.responseId)) return;
    // Live already returns this response to speech. Persist evidence without appending it again.
    store.recordResult({ result_id: randomUUID(), call_id: a.callId, delegation_id: event.delegationId,
      context_revision: delegation.revision, revision: delegation.resultRevision + 1, status: event.status, spoken_summary: event.summary,
      business_ref: event.responseId, ...(event.evidenceUrls?.length ? { evidence_urls: event.evidenceUrls } : {}) });
    delegation.resultRevision++;
    delegation.responses.add(event.responseId);
  }
  function liveEvent(a: Active, event: LiveEvent): void {
    if (disposed) return;
    if (event.type === 'closed') {
      if (!a.liveFinalized) { a.liveFinalized = true; clearTimeout(a.finalTimer); store.settleUsage(a.callId, event.finalization === 'complete' ? event.seconds : undefined); a.resolveFinalized?.(); finalizing.delete(a); }
      if (current(a) && !a.stopping) void stop(a, 'live_closed');
      return;
    }
    if (event.type === 'managedResponse') {
      try { recordManagedResult(a, event); } catch { if (current(a) && !a.stopping) void stop(a, 'delegation_audit_failed'); }
      return;
    }
    if (!current(a) || a.stopping) return;
    try {
      if (event.type === 'ready') {
        a.sessionId = event.sessionId; safeTransition(a, 'connected', { live_ready: true });
        a.audio = new CallAudio(a.route.voice, a.providerRef!, config.live.sample_rate_hz[a.route.target.channel], a.live!, reason => { void stop(a, reason); }, dependencies.resampler,
          // ElevenLabs sends each reply faster than real time; keep all of it (up to a minute) instead of dropping speech.
          config.live.elevenlabs?.agent_ids[a.route.target.channel] ? 60000 : undefined);
        a.closing = new ClosingDetector(() => a.audio?.hasPendingSpeech() ?? false, () => { if (current(a) && !a.stopping) void stop(a, 'conversation_complete'); });
        void greet(a);
      } else if (event.type === 'audio') { a.closing?.audio(event.pcm); a.audio?.play(event.pcm); }
      else if (event.type === 'interrupted') a.audio?.interrupt();
      else if (event.type === 'transcript') transcript(a, event);
      else if (event.type === 'delegation') {
        if (event.target === 'responses') recordManagedDelegation(a, event.id, event.offsetMs);
        else scheduleDelegation(a, event.id, event.offsetMs);
      }
      else if (event.type === 'fault') void stop(a, 'live_fault');
    } catch { void stop(a, 'live_event_failed'); }
  }
  function callbacks(target: TargetConfig): VoiceEvents {
    return {
      state(ref, state, reason) {
        if (disposed) return;
        const a = active; if (!a || a.route.target.channel !== target.channel || (a.providerRef && ref && a.providerRef !== ref)) return;
        if (ref) a.providerRef = ref;
        if (state === 'ended') {
          clearMedia(a); a.stopping = true; finishLive(a);
          safeTransition(a, 'ended', ref ? { provider_call_ref: ref } : {});
          if (!a.live) store.settleUsage(a.callId, 0);
          active = undefined;
        } else {
          safeTransition(a, state, ref ? { provider_call_ref: ref } : {});
          if (state === 'connected') {
            clearTimeout(a.ringTimer);
            if (!a.durationTimer && !a.stopping) {
              const durationMs = config.calling.max_call_seconds * 1000;
              a.durationTimer = setTimeout(() => { void stop(a, 'duration_limit'); }, durationMs);
              a.warningTimer = setTimeout(() => {
                if (!current(a) || a.stopping || !a.greeted || !a.live) return;
                const call = store.getCall(a.callId);
                if (call.state !== 'connected' || !call.live_ready) return;
                try {
                  a.live.instructions('Briefly tell the caller, in the language of the current conversation context, that this call will end soon because it is approaching its maximum duration.');
                } catch { /* A best-effort warning never changes the hard deadline or retries an unknown append. */ }
              }, durationMs - Math.min(30_000, durationMs / 2));
            }
            void beginLive(a);
          } else if (state === 'uncertain') void stop(a, reason ?? 'platform_outcome_unknown', true);
        }
      },
      audio(ref, pcm) { const a = active; if (a?.route.target.channel === target.channel && a.providerRef === ref && !a.stopping) a.audio?.receive(pcm); },
      audioReady(ref) { const a = active; if (!a || a.route.target.channel !== target.channel || (a.providerRef && a.providerRef !== ref)) return;
        a.providerRef = ref; a.mediaReady = true; safeTransition(a, store.getCall(a.callId).state, { audio_ready: true, provider_call_ref: ref }); void beginLive(a); },
      incoming(ref, allowed) { void incoming(target, ref, allowed); },
      fault() { readyChannels.delete(target.channel); const a = active; if (a?.route.target.channel === target.channel) void stop(a, 'platform_worker_failed', true); },
    };
  }
  async function incoming(target: TargetConfig, ref: string, allowed: boolean): Promise<void> {
    const route = routes.get(target.id); if (!route) return;
    if (!allowed || closing || store.isPaused(!config.calling.enabled)) { await route.voice.reject(ref).catch(() => {}); return; }
    try {
      const created = store.createCall('platform', `incoming:${target.channel}:${ref}`, { target_id: target.id,
        context_ref: `inbound:${target.id}`, correlation_ref: `incoming:${ref}`,
        expires_at: new Date(Date.now() + config.calling.max_request_ttl_seconds * 1000).toISOString(),
      }, { enabled: true, allowedTargets: new Set([target.id]), maxTtlSeconds: config.calling.max_request_ttl_seconds, direction: 'inbound', channel: target.channel });
      if (created.replayed) return;
      await start(created.call, ref);
    } catch { await route.voice.reject(ref).catch(() => {}); }
  }
  async function start(call: CallStatus, incomingRef?: string): Promise<void> {
    const route = routes.get(call.target_id);
    if (store.getCall(call.call_id).state !== 'requested' || active) return;
    if (!route || !backend || closing || store.isPaused(!config.calling.enabled) || !readyChannels.has(route.target.channel)) {
      store.transition(call.call_id, 'ended', { reason: 'runtime_unavailable' });
      if (incomingRef && route) await route.voice.reject(incomingRef).catch(() => {});
      return;
    }
    let context: BackendContext;
    try {
      store.reserveUsage(call.call_id, { dailySeconds: config.calling.daily_live_seconds, maxSeconds: config.calling.max_call_seconds, timeZone: config.timezone });
      context = await openingContext(call, route, 'before_dial');
      if (disposed) return;
      if (closing || store.isPaused(!config.calling.enabled) || context.obsolete || Date.parse(call.expires_at) <= Date.now() || store.getCall(call.call_id).state !== 'requested') {
        if (store.getCall(call.call_id).state === 'requested') store.transition(call.call_id, 'ended', { reason: context.obsolete ? 'context_obsolete' : store.isPaused(false) ? 'paused' : 'expired' });
        store.settleUsage(call.call_id, 0); if (incomingRef) await route.voice.reject(incomingRef); return;
      }
    } catch {
      if (disposed) return;
      if (store.getCall(call.call_id).state === 'requested') store.transition(call.call_id, 'ended', { reason: 'preflight_failed' });
      try { store.settleUsage(call.call_id, 0); } catch { /* reserve may have failed */ }
      if (incomingRef) await route.voice.reject(incomingRef).catch(() => {}); return;
    }
    if (active || closing) return;
    const a: Active = { callId: call.call_id, route, controller: new AbortController(), context, revision: 1, seq: 0,
      fragments: [], transcriptIds: new Set(), delegations: new Map(), managedDelegations: new Map(), results: new Set(), mediaReady: false, startingLive: false, greetingStarted: false, greeted: false, stopping: false, liveFinalized: false,
      ...(incomingRef ? { providerRef: incomingRef } : {}), };
    // Persist dispatch before the platform side effect; persistence failure must prevent dialing.
    store.transition(a.callId, incomingRef ? 'ringing' : 'dialing', incomingRef ? { provider_call_ref: incomingRef } : {});
    active = a;
    a.ringTimer = setTimeout(() => { void stop(a, 'ring_timeout'); }, config.calling.ring_timeout_seconds * 1000);
    try {
      const ref = incomingRef ? await route.voice.accept(incomingRef, a.controller.signal) : await route.voice.dial(route.target.id === 'visitor' ? store.visitorFor(call.call_id)!.phone : route.peerId, a.controller.signal);
      a.providerRef = ref;
      if (a.stopping || !current(a)) { await route.voice.end(ref); return; }
      safeTransition(a, store.getCall(call.call_id).state, { provider_call_ref: ref });
    } catch (error) {
      if (error instanceof DialRejected) {
        // The platform refused before any call existed: end cleanly, nothing to reconcile.
        clearMedia(a); a.stopping = true; finishLive(a);
        safeTransition(a, 'ended', { reason: 'dial_rejected' }); store.settleUsage(a.callId, 0);
        if (active === a) active = undefined;
        return;
      }
      await stop(a, 'platform_request_unknown', true);
    }
  }
  async function onResult(result: DelegationResult): Promise<void> {
    const a = active;
    if (closing || !a || a.callId !== result.call_id || a.stopping || !a.live || a.results.has(result.result_id) || a.managedDelegations.has(result.delegation_id)) return;
    const record = store.getRecord(a.callId);
    const delegation = record.delegations.find(item => item.delegation_id === result.delegation_id);
    if (!delegation || delegation.context_revision !== result.context_revision || record.call.state !== 'connected' || !record.call.live_ready) return;
    a.results.add(result.result_id);
    try {
      for (const part of chunks(result.spoken_summary)) {
        const latest = store.getRecord(a.callId);
        if (a.stopping || latest.call.state !== 'connected' || latest.delegations.find(item => item.delegation_id === result.delegation_id)?.context_revision !== result.context_revision) return;
        a.live.commentary(part, result.delegation_id);
      }
    } catch { await stop(a, 'result_append_unknown'); }
  }
  const retryTimers = new Set<ReturnType<typeof setTimeout>>();
  // Website visitors are called through the paired WhatsApp session; their number is bound per call, never as a target.
  function bindVisitor(voice: VoiceDriver): void {
    if (config.visitor_calls) routes.set('visitor', { target: { id: 'visitor', channel: 'whatsapp', account_ref: config.channels.whatsapp.account_ref ?? 'whatsapp-owner', principal_ref: 'visitor', enabled: true }, peerId: '', voice });
  }
  function retryTarget(target: TargetConfig, peerId: string, attempt: number): void {
    if (closing || disposed) return;
    const delay = Math.min(60_000, 2000 * 2 ** Math.min(attempt, 5));
    const timer = setTimeout(() => { retryTimers.delete(timer); void connectTarget(target, peerId, attempt + 1); }, delay);
    timer.unref(); retryTimers.add(timer);
  }
  /** Connects one channel. A failure (for example WaCalls still reopening its session after a redeploy) is retried in the background, never left dead. */
  async function connectTarget(target: TargetConfig, peerId: string, attempt = 0): Promise<void> {
    if (closing || disposed) return;
    let voice: VoiceDriver | undefined;
    const events = callbacks(target);
    const fault = events.fault;
    events.fault = () => {
      fault();
      // The link dropped while running: drop this driver and connect again.
      if (!voice || routes.get(target.id)?.voice !== voice) return;
      routes.delete(target.id);
      if (routes.get('visitor')?.voice === voice) routes.delete('visitor');
      void deadline(voice.close(), 5000).catch(() => {});
      console.warn(`channel_reconnect=${target.channel}`);
      retryTarget(target, peerId, 0);
    };
    try {
      if (dependencies.voice) voice = await dependencies.voice(target, peerId, events);
      else if (target.channel === 'telegram' && config.channels.telegram.enabled) {
        const channel = config.channels.telegram;
        voice = await createTelegramProcess({ apiId: channel.api_id ?? Number(channel.api_id_env ? env(channel.api_id_env) : undefined), apiHashFile: file(channel.api_hash_file), sessionFile: file(channel.session_file), peerId }, events);
      } else if (target.channel === 'whatsapp' && config.channels.whatsapp.enabled) {
        const channel = config.channels.whatsapp;
        voice = await createWhatsAppDriver({ baseUrl: channel.endpoint, sessionId: channel.account_ref, peerId, mediaSecret: await secret(file(channel.media_token_file)), dynamicTargets: !!config.visitor_calls }, events);
      } else return;
      if (closing || disposed) { await deadline(voice.close(), 5000).catch(() => {}); return; }
      routes.set(target.id, { target, peerId, voice }); readyChannels.add(target.channel);
      if (target.channel === 'whatsapp' && !routes.has('visitor')) bindVisitor(voice);
      if (attempt > 0) console.warn(`channel_connected=${target.channel} attempt=${attempt}`);
    } catch {
      // Startup never starts interactive authorization; it only checks the existing session again later.
      console.warn(`channel_connect_failed=${target.channel} attempt=${attempt}`);
      retryTarget(target, peerId, attempt);
    }
  }
  if (config.calling.enabled && backend) {
    for (const target of config.targets) {
      if (!target.enabled || !config.channels[target.channel].enabled) continue;
      const peerId = target.peer_id ?? (target.peer_id_env ? env(target.peer_id_env) : undefined); if (!peerId) continue;
      await connectTarget(target, peerId);
    }
    // No receiving number is needed to call leads: with visitor calls on and no WhatsApp receiving number,
    // the linked WhatsApp starts on its own (outgoing calls only; incoming calls are not accepted).
    const hasWhatsAppTarget = config.targets.some(t => t.channel === 'whatsapp' && t.enabled);
    if (config.visitor_calls && config.channels.whatsapp.enabled && !hasWhatsAppTarget)
      await connectTarget({ id: 'whatsapp-outgoing', channel: 'whatsapp', account_ref: config.channels.whatsapp.account_ref ?? 'whatsapp-owner', principal_ref: 'outgoing-only', enabled: true }, '');
  }
  // A call left "uncertain" (the platform lost track of it) would otherwise block every later call until someone
  // reconciled it by hand. Once it is older than the longest possible call, it is recorded as ended and labelled
  // unconfirmed (reason auto_closed_unconfirmed); the old link is reconnected, and a fresh WhatsApp link only
  // reports ready after it has checked that the platform holds no call. Nothing is ever redialled.
  const staleUncertainMs = (config.calling.ring_timeout_seconds + config.calling.max_call_seconds) * 1000 + 120_000;
  function recycle(voice: VoiceDriver, providerRef: string | undefined): void {
    const owner = [...routes.entries()].find(([id, route]) => id !== 'visitor' && route.voice === voice);
    // Already replaced, e.g. after a link fault: the fault path already asked it to hang up, and the new link made its own check.
    if (!owner) return;
    // Taken out of service at once, so no new call can be placed on the stuck link.
    for (const [id, route] of [...routes.entries()]) if (route.voice === voice) routes.delete(id);
    readyChannels.delete(owner[1].target.channel);
    console.warn(`channel_reconnect=${owner[1].target.channel} after=auto_closed_unconfirmed`);
    void (async () => {
      if (providerRef) await deadline(voice.end(providerRef), 5000).catch(() => {});
      await deadline(voice.close(), 5000).catch(() => {});
      retryTarget(owner[1].target, owner[1].peerId, 0);
    })();
  }
  function sweepStaleUncertain(): void {
    if (closing || disposed) return;
    let calls: CallStatus[] = [];
    try { calls = store.listCalls(); } catch { return; }
    const now = Date.now();
    for (const call of calls) {
      try {
        if (call.state !== 'uncertain') continue;
        const created = Date.parse(call.created_at);
        if (!Number.isFinite(created) || now - created <= staleUncertainMs) continue;
        const a = active?.callId === call.call_id ? active : undefined;
        store.transition(call.call_id, 'ended', { reason: 'auto_closed_unconfirmed' });
        console.warn(`call_auto_closed=${call.call_id} was=${call.reason ?? 'unknown'}`);
        if (!a) continue;
        clearMedia(a); a.stopping = true; finishLive(a);
        if (active === a) active = undefined;
        recycle(a.route.voice, a.providerRef);
      } catch (error) {
        console.warn(`call_auto_close_failed=${call.call_id} ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
      }
    }
  }
  const sweepTimer = setInterval(sweepStaleUncertain, 30_000);
  sweepTimer.unref();
  const outbox = backend ? new OutboxWorker(backend, store, config.events.retry_deadline_hours) : undefined;
  const outboxAbort = new AbortController();
  let outboxFlight: Promise<unknown> | undefined;
  const outboxTimer = setInterval(() => {
    if (!outbox || outboxFlight || closing) return;
    outboxFlight = outbox.runOnce(10, outboxAbort.signal).catch(() => {}).finally(() => { outboxFlight = undefined; });
  }, 1000);
  outboxTimer.unref();
  return {
    readyChannels,
    onCallCreated: call => start(call),
    async onEnd(call) {
      const a = active; if (a?.callId === call.call_id) await stop(a, 'cancelled');
      else { const latest = store.getCall(call.call_id); if (!latest.provider_call_ref && ['requested', 'ending'].includes(latest.state)) store.transition(call.call_id, 'ended', { reason: 'cancelled' }); }
    },
    onResult,
    async close() {
      closing = true;
      for (const timer of retryTimers) clearTimeout(timer); retryTimers.clear();
      clearInterval(outboxTimer); clearInterval(sweepTimer); outboxAbort.abort();
      if (active) await stop(active, 'shutdown', true);
      const cleanup = await Promise.allSettled([...routes.values()].map(route => deadline(route.voice.close(), 5000)));
      await Promise.allSettled([...finalizing].flatMap(a => a.finalized ? [a.finalized] : []));
      if (outboxFlight) await deadline(outboxFlight, 1000).catch(() => {});
      readyChannels.clear(); disposed = true;
      if (cleanup.some(result => result.status === 'rejected')) throw new Error('platform_cleanup_unknown');
    },
  };
}
