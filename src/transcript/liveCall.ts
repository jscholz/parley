/**
 * @fileoverview Words for a live voice call in the transcript
 * (docs/LIVE_VOICE.md §Recording): the call's card subtitle and the label
 * on each line said during it. Pure — the reconciler draws with these and
 * the unit test pins them.
 */

import { agentRoleLabel } from '../config.ts';
import type { LiveMeta } from '../../proxy/parley/contract/envelopes.ts';
export type { LiveMeta };

/** m:ss, or h:mm:ss — a call's length on its card. */
export function fmtCallDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The line under a live call card's title: recording, or how long the
 *  call was and "with video" when the camera was recorded (owner, box
 *  round 1: "Live call · m:ss", never "Meeting transcript"). */
export function callCardSubtitle(spec: { live?: boolean; durationMs?: number; video?: boolean; text_only?: boolean }): string {
  if (spec.live) return spec.text_only ? 'Live call · text only' : 'Live call · recording…';
  const parts = ['Live call'];
  if (typeof spec.durationMs === 'number' && spec.durationMs > 0) parts.push(fmtCallDuration(spec.durationMs));
  if (spec.text_only) parts.push('text only');
  else if (spec.video === true) parts.push('with video');
  return parts.join(' · ');
}

/** Who said a line of a live call, as its row labels it. */
export function liveLineLabel(role: 'user' | 'assistant'): string {
  return role === 'user' ? 'You' : agentRoleLabel();
}

/** The origin of a turn a live call put to the agent (audio-bridge
 *  agent_turn.py, `ask_agent`): its text is the call's digest, then the
 *  request (live_voice.py with_digest). Shown as one compact line. */
export const LIVE_ASK_ORIGIN = 'live_ask';
const LIVE_ASK_REQUEST = '[Request from the live call]';

export function hasSpokenText(content: unknown): boolean {
  return typeof content === 'string' && content.trim().length > 0;
}

export function sameCall(a: LiveMeta, b?: LiveMeta): boolean {
  return !!a.live_call && a.live_call === b?.live_call && a.generation === b.generation;
}

export interface LiveAsk {
  meeting?: boolean;
  request: string;
  context: string[];
  pictures?: number;
  /** The request exactly as the agent got it (LiveMeta.sent_request). */
  sent?: string;
  answeredMs?: number;
  /** The camera frames sent, when the chat keeps them as attachments. */
  frames?: import('../chat.ts').LineAttachment[];
  voicedAnswer?: string;
  answer?: string;
  verdict?: LiveVerdict;
  spoken?: LiveMeta['spoken'];
  /** Withdrawn on the call (LiveMeta.cancelled). */
  cancelled?: boolean;
}

export type LiveVerdict = { kind: 'confirmed' } | { kind: 'corrected'; correction: string };

/** Keep unrecognised requests intact. One frame can have
 * both a path and a screenshot tag. */
export function liveAskView(text: string): LiveAsk {
  const t = String(text ?? '').replace(/^\s*\[voice\]\s*/, '').trim();
  const meeting = t.startsWith('[Meeting with other people present.');
  const header = meeting && t.includes('[Request from the meeting]') ? '[Request from the meeting]' : LIVE_ASK_REQUEST;
  const i = t.lastIndexOf(header);
  const context = i < 0 ? [] : t.slice(0, i).split('\n').map(l => l.trim())
    .filter(l => l && !/^\[Live call\b/.test(l));
  const body = i < 0 ? t : t.slice(i + header.length).trim();
  let paths = 0, screenshots = 0;
  const request = body.split('\n').filter(line => {
    if (/^\[Image attached at: .+\]$/i.test(line.trim())) paths++;
    else if (/^\[screenshot\]$/i.test(line.trim())) screenshots++;
    else return true;
    return false;
  }).join('\n').trim();
  const ask: LiveAsk = { request, context };
  if (meeting) ask.meeting = true;
  if (paths || screenshots) ask.pictures = Math.max(paths, screenshots);
  const marker = /The voice model has already answered the person:\s*["“]([\s\S]+?)["”]\s*\.?\s*(?:Write two lines in the content field\b[\s\S]*)?$/i.exec(request);
  if (marker && marker.index > 0 && marker[1].trim()) {
    ask.request = request.slice(0, marker.index).trim();
    ask.voicedAnswer = marker[1].trim();
  }
  return ask;
}

export function liveReplyView(text: string): Pick<LiveAsk, 'answer' | 'verdict'> {
  const reply = String(text ?? '').trim();
  const split = reply.lastIndexOf('\n');
  const last = reply.slice(split + 1).trim();
  const answer = reply.slice(0, split + 1).trim();
  if (/^CONFIRMED[.!?,:;…]*$/i.test(last)) return { answer, verdict: { kind: 'confirmed' } };
  if (/^(Actually|Not quite),/i.test(last)) return { answer, verdict: { kind: 'corrected', correction: last } };
  return { answer: reply };
}

export function spokenTextKey(text: string): string {
  return text.replace(/[“”"]/g, '').replace(/[‘’]/g, "'").replace(/^'|'$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** How a hand-over row says its answer was not (fully) heard on the call. */
export const UNSPOKEN_NOTE: Record<'cut' | 'no', string> = { no: 'not spoken', cut: 'cut off' };

export function liveAskSummary(ask: LiveAsk): string {
  const name = agentRoleLabel();
  const summary = ask.voicedAnswer ? `${name} checked: ${ask.request}` : `Asked the ${name.toLowerCase()}: ${ask.request}`;
  const note = ask.cancelled ? 'cancelled' : ask.spoken === 'no' || ask.spoken === 'cut' ? UNSPOKEN_NOTE[ask.spoken] : '';
  return note ? `${summary} · ${note}` : summary;
}

/** How a delegation's answer went on the call, for the row's Outcome. */
const SPOKEN_OUTCOME: Record<'yes' | 'cut' | 'no', string> = { yes: 'spoken', cut: 'cut off', no: 'not spoken' };

function fmtSeconds(ms: number): string {
  return ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`;
}

export interface LiveAskSections {
  request: string;
  /** The call lines the agent got; empty = none. */
  context: string[];
  camera: string;
  outcome: string;
}

/** The expanded hand-over row, in order: what the agent was asked (exactly,
 *  when the row carries it), the call lines sent with it, the camera frames,
 *  and how it went. Rows from before `sent_request` show what they have. */
export function liveAskSections(ask: LiveAsk): LiveAskSections {
  const n = Math.max(ask.pictures ?? 0, ask.frames?.length ?? 0);
  const parts: string[] = [];
  if (typeof ask.answeredMs === 'number' && Number.isFinite(ask.answeredMs)) parts.push(`answered in ${fmtSeconds(ask.answeredMs)}`);
  else if (ask.answer?.trim()) parts.push('answered');
  if (ask.cancelled) parts.push('cancelled');
  else if (ask.verdict) parts.push(ask.verdict.kind);
  else if (ask.spoken && SPOKEN_OUTCOME[ask.spoken]) parts.push(SPOKEN_OUTCOME[ask.spoken]);
  const outcome = parts.join(' · ');
  return {
    request: ask.sent ?? ask.request,
    context: ask.context.filter(line => line.trim()),
    camera: n ? `${n} frame${n === 1 ? '' : 's'}` : 'None',
    outcome: outcome ? outcome[0].toUpperCase() + outcome.slice(1) : 'No answer yet',
  };
}

/** WebRTC supplies a continuous track with no item timestamps. Start at
 * detected speech (or after a short grace on silent/unmetered peers). */
export function heardPrefix(text: string, elapsedMs: number): string {
  if (elapsedMs < 0) return '';
  const count = 1 + Math.floor(elapsedMs / 375);
  const next = Array.from(text.matchAll(/\S+/gu))[count];
  return next ? text.slice(0, next.index).trimEnd() : text;
}

export interface CallSpeech {
  live_ask?: LiveMeta;
  key: string;
  item: string;
  role: 'assistant' | 'user';
  timestamp: number;
  text: string;
  final: boolean;
  visible: string;
  started?: number;
  interrupted?: boolean;
  storedKey?: string;
}

export function advanceSpeech(line: CallSpeech, now: number, audible: boolean): boolean {
  if (line.interrupted) return false;
  if (line.role === 'assistant' && line.started == null) {
    if (audible) line.started = now;
    else if (now - line.timestamp >= 750) line.started = line.timestamp + 750;
    else return false;
  }
  const before = line.visible;
  line.visible = line.role === 'user' ? line.text : heardPrefix(line.text, now - line.started!);
  return before !== line.visible;
}

export function provisional(line: CallSpeech): boolean {
  return !line.interrupted && (!line.final || line.visible !== line.text);
}
