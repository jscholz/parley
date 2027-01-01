import type { CallMode } from './realtime.ts';
import type { LiveCallSave } from './callStyle.ts';
import type { TimedWord } from '../shared/stt-provider.ts';

// JSON object boundary only. Admission, timing and provider events belong to the session.
export type Transport = 'socket' | 'dc' | 'signaling';
const profile = { agentLabel: 'string?', agentAliases: 'strings?', agentAbout: 'string?', meetingAgentSpeak: 'string?' } as const;
const admission = { ...profile, echoCancelled: 'bool?', recorder_ms: 'int?', mode: 'string', liveCallSave: 'string?' } as const;
const dictationStart = { chat_id: 'string', take_id: 'string', keyterms: 'strings', sample_rate: 'int', resume_from: 'int?', words: 'bool?' } as const;
const shapes = {
  start: { ...admission, meeting: 'string', chat_id: 'string', capture_id: 'string', muted: 'bool', continuous_pcm: 'bool?', liveCallSave: 'string' },
  offer: { ...admission, callCues: 'string?', run_id: 'string?', variant: 'string?', meeting: 'string?', chat_id: 'string?', capture_id: 'string?', sdp: 'string', conv_name: 'nullable?', voice: 'string?', keyterms: 'strings?' },
  answer: { sdp: 'string', peer_id: 'string', mode: 'string?' },
  ready: { speak_control: 'bool?' }, error: { code: 'string?' },
  'live-state': { state: 'string', detail: 'string?' }, listening: {}, 'stt-down': {}, 'stt-up': {},
  'live-transcript': { role: 'string', text: 'string', item_id: 'string', is_final: 'bool', interrupted: 'bool?', live_ask: 'object?' },
  'live-delegation': { state: 'string', request: 'string?', detail: 'string?' },
  'live-recording': { state: 'string?', capture_id: 'string?', detail: 'string?' },
  'live-camera': { state: 'string', dropped: 'int?' },
  'live-idle-warning': { seconds_left: 'number?' }, 'live-idle-cleared': {},
  'link-quality': { state: 'string', stalled_s: 'number?' },
  'live-reply-held': { held_id: 'string?', held_seq: 'int?', seq: 'int?', expires_ms: 'int?', utterance_id: 'nullable?' },
  'live-reply-dropped': { held_id: 'string?', reason: 'string?', seq: 'int?' },
  'live-reply': { reply_id: 'uint32', playback_ack: 'bool?' },
  'live-reply-end': { reply_id: 'uint32' }, 'live-interrupted': { reply_id: 'uint32?' },
  'live-playout': { reply_id: 'string', sent_ms: 'int', at_sample: 'int?' },
  'live-playback': { reply_id: 'id', played_ms: 'int', at_sample: 'int', queued_ms: 'int?' },
  'live-audio-route': { output: 'route' },
  barge: {}, 'meeting-mute': { muted: 'bool' }, 'agent-profile': profile, 'live-keepalive': {},
  'live-frame': { id: 'int', part: 'int', parts: 'int', data: 'string' },
  'live-camera-off': {}, 'camera-frame': { jpeg: 'string' }, 'camera-off': {},
} as const;
const socketShapes = { ...shapes,
  ack: { seq: 'int' }, finish: { two_pass: 'bool?' },
  // words: [[text, start_s, end_s], …] on the take's clock, for a take that
  // asked (start.words) — the web's caret placement (dictate.ts).
  transcript: { role: 'string', text: 'string', is_final: 'bool', words: 'words?' },
  'dictation-final': { id: 'nullable', text: 'string?', error: 'string?', words: 'words?' },
} as const;
type Values = { route: 'speaker' | 'receiver' | 'headphones' | 'bluetooth' | 'other';
  words: TimedWord[]; string: string; nullable: string | null; strings: string[]; bool: boolean; number: number;
  int: number; uint32: number; id: string | number; object: object };
type Fields<S> = { [K in keyof S as S[K] extends keyof Values ? K : never]: Values[S[K] & keyof Values] }
  & { [K in keyof S as S[K] extends keyof Values ? never : K]?: S[K] extends `${infer T extends keyof Values}?` ? Values[T] : never };
type Kind = keyof typeof socketShapes;
export type VoiceEvent = ({ type: 'start' } & Fields<typeof dictationStart>) | { [K in Kind]: { type: K } & Fields<typeof socketShapes[K]> }[Kind];

function valid(rule: string, value: unknown, transport: Transport): boolean {
  switch (rule) {
    case 'nullable': return value === null || typeof value === 'string';
    case 'route':
    case 'string': return typeof value === 'string';
    case 'strings': return Array.isArray(value) && value.every(s => typeof s === 'string');
    case 'bool': return typeof value === 'boolean';
    case 'number': return Number.isFinite(value);
    case 'object': return !!value && typeof value === 'object' && !Array.isArray(value);
    case 'words': return Array.isArray(value) && value.every((w) => Array.isArray(w) && w.length === 3
      && typeof w[0] === 'string' && Number.isFinite(w[1]) && Number.isFinite(w[2]) && 0 <= w[1] && w[1] <= w[2]);
    case 'id': return valid(transport === 'socket' ? 'uint32' : 'string', value, transport);
    case 'uint32': case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && (rule !== 'uint32' || (value > 0 && value <= 0xffffffff));
    default: return false;
  }
}

export function decodeVoice(wire: unknown, transport: Transport, policy: 'strict' | 'receiving' = 'strict'): VoiceEvent | null {
  if (!wire || typeof wire !== 'object' || Array.isArray(wire)) throw Error('invalid');
  const input = wire as Record<string, unknown>;
  const type = input.type;
  if (typeof type !== 'string') throw Error('invalid');
  if (!Object.hasOwn(transport === 'socket' ? socketShapes : shapes, type)) return null;
  if (policy === 'strict' && 'version' in input && input.version !== 1) throw Error('version');
  if (type === 'offer') {
    if ('conv_name' in input && !valid('nullable', input.conv_name, transport)) throw Error('invalid');
    if ('session_id' in input && typeof input.session_id !== 'string') throw Error('invalid');
  }
  const result: Record<string, unknown> = { type };
  const dictation = type === 'start' && 'sample_rate' in input;
  const fields: Record<string, string> = { ...(dictation ? dictationStart : socketShapes[type as Kind]) };
  if (type === 'live-interrupted' && transport === 'socket') fields.reply_id = 'uint32';
  for (const [key, rule] of Object.entries(fields)) {
    const value = key === 'conv_name' && !input[key] && input.session_id ? input.session_id : input[key];
    if (value === undefined && rule.endsWith('?')) continue;
    if (!valid(rule.replace(/\?$/, ''), value, transport)) {
      if (policy === 'receiving' && rule.endsWith('?')) continue;
      throw Error('invalid');
    }
    result[key] = value;
  }
  if (type === 'live-audio-route' && !['speaker', 'receiver', 'headphones', 'bluetooth'].includes(result.output as string)) {
    result.output = 'other';
  }
  // Older DC peers omit the sample clock. Playback falls back to sender stats.
  if (type === 'live-playout' && policy === 'strict' && result.at_sample === undefined) throw Error('invalid');
  if (!dictation && type === 'start' && (result.mode !== 'live' || result.liveCallSave !== 'off')) throw Error('invalid');
  return result as VoiceEvent;
}

export function encodeVoice(event: VoiceEvent, transport: Transport): VoiceEvent {
  const wire = decodeVoice(event, transport);
  if (!wire) throw Error('invalid');
  return wire;
}

export const voiceType = {
  state: 'live-state', transcript: 'live-transcript', delegation: 'live-delegation',
  interrupted: 'live-interrupted', playout: 'live-playout', held: 'live-reply-held',
  recording: 'live-recording', warning: 'live-idle-warning', cleared: 'live-idle-cleared',
  camera: 'live-camera', listening: 'listening', quality: 'link-quality',
} as const satisfies Record<string, Kind>;

/** The dictation socket's bridge messages (dictationLink.ts compares against these). */
export const dictationType = {
  ack: 'ack', words: 'transcript', final: 'dictation-final', error: 'error',
} as const satisfies Record<string, Kind>;

// The app listener also receives non-live events on other call modes.
export type VoiceDataEvent = Extract<VoiceEvent, {
  type: (typeof voiceType)[keyof typeof voiceType] | 'live-reply-dropped' | 'stt-up' | 'stt-down';
}>;

export function receiveVoice(data: unknown): VoiceEvent | null {
  try {
    return typeof data === 'string' ? decodeVoice(JSON.parse(data), 'dc', 'receiving') : null;
  } catch { return null; }
}

export function receiveAnswer(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  try {
    const answer = decodeVoice({ type: 'answer', sdp: '', ...body }, 'signaling', 'receiving');
    return answer?.type === 'answer' ? answer : null;
  } catch { return null; }
}

// Construct in wire order. encodeVoice normalizes into schema order instead.
export const voiceMessage = {
  barge: () => ({ type: 'barge' } satisfies VoiceEvent),
  keepalive: () => ({ type: 'live-keepalive' } satisfies VoiceEvent),
  cameraOff: () => ({ type: 'live-camera-off' } satisfies VoiceEvent),
  mute: (muted: boolean) => ({ type: 'meeting-mute', muted } satisfies VoiceEvent),
  profile: (fields: Fields<typeof profile>) => ({ type: 'agent-profile', ...fields } satisfies VoiceEvent),
  frame: (id: number, part: number, parts: number, data: string) =>
    ({ type: 'live-frame', id, part, parts, data } satisfies VoiceEvent),
  playback: (reply_id: string, played_ms: number, at_sample: number, queued_ms: number) =>
    ({ type: 'live-playback', reply_id, played_ms, at_sample, queued_ms } satisfies VoiceEvent),
  // Live dictation socket (/api/rtc/dictation → audio-bridge/dictation_socket.py),
  // the same messages as the iPhone's VoiceProtocol.dictation / .finish.
  dictationStart: (chat_id: string, take_id: string, keyterms: string[], resume_from: number, words = false) =>
    ({ type: 'start', chat_id, take_id, keyterms, sample_rate: 16000, resume_from, ...(words && { words }) } satisfies VoiceEvent),
  dictationFinish: (two_pass: boolean) => ({ type: 'finish', two_pass } satisfies VoiceEvent),
};

/** One dictation-socket message from the bridge, or null for an unknown type
 *  (ignored, as the phone does). Throws on a malformed one. */
export function receiveDictation(data: unknown): VoiceEvent | null {
  if (typeof data !== 'string') throw Error('invalid');
  return decodeVoice(JSON.parse(data), 'socket', 'receiving');
}

type Profile = Fields<typeof profile>;
type Local = RTCSessionDescriptionInit | null;

export function callOffer(local: Local, options: {
  mode: CallMode; profile?: Profile; liveCallSave: LiveCallSave; echoCancelled: boolean;
  sessionId?: string | null; chatId?: string | null; keyterms: string[]; voice: string;
}) {
  const { mode, profile, liveCallSave, sessionId, chatId, keyterms, voice, echoCancelled } = options;
  return {
    sdp: local?.sdp ?? '', type: local?.type as 'offer' ?? 'offer', mode,
    ...(mode === 'live' ? { liveCallSave, ...profile } : {}),
    conv_name: sessionId || null, keyterms,
    ...(voice && { voice }), ...(chatId && { chat_id: chatId }),
    // This page sounds a live call's cues itself, on the call's own output
    // (liveVoice.ts): the bridge renders none into the call audio.
    ...(mode === 'live' && { echoCancelled, callCues: 'output' }),
  } satisfies VoiceEvent;
}

export function meetingOffer(local: Local, profile: Profile, captureId: string,
  elapsed: number, echoCancelled: boolean, chat: string) {
  return {
    type: 'offer', capture_id: captureId, recorder_ms: Math.max(0, elapsed),
    sdp: local?.sdp, mode: 'live', meeting: profile.agentLabel || 'Agent', echoCancelled,
    ...profile, chat_id: chat, liveCallSave: 'off',
  } satisfies VoiceEvent;
}
