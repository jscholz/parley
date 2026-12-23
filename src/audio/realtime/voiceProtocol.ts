// JSON object boundary only. Admission, timing and provider events belong to the session.
export type Transport = 'socket' | 'dc' | 'signaling';
const profile = { agentLabel: 'string?', agentAliases: 'strings?', agentAbout: 'string?', meetingAgentSpeak: 'string?' } as const;
const admission = { ...profile, echoCancelled: 'bool?', recorder_ms: 'int?', mode: 'string', liveCallSave: 'string?' } as const;
const shapes = {
  start: { ...admission, meeting: 'string', chat_id: 'string', capture_id: 'string', muted: 'bool', continuous_pcm: 'bool?', liveCallSave: 'string' },
  offer: { ...admission, meeting: 'string?', chat_id: 'string?', capture_id: 'string?', sdp: 'string', conv_name: 'nullable?', voice: 'string?', keyterms: 'strings?' },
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
  'live-playout': { reply_id: 'string', sent_ms: 'int', at_sample: 'int' },
  'live-playback': { reply_id: 'id', played_ms: 'int', at_sample: 'int', queued_ms: 'int?' },
  'meeting-mute': { muted: 'bool' }, 'agent-profile': profile, 'live-keepalive': {},
  'live-frame': { id: 'int', part: 'int', parts: 'int', data: 'string' },
  'live-camera-off': {}, 'camera-frame': { jpeg: 'string' }, 'camera-off': {},
} as const;
type Values = { string: string; nullable: string | null; strings: string[]; bool: boolean; number: number;
  int: number; uint32: number; id: string | number; object: Record<string, unknown> };
type Fields<S> = { [K in keyof S as S[K] extends keyof Values ? K : never]: Values[S[K] & keyof Values] }
  & { [K in keyof S as S[K] extends keyof Values ? never : K]?: S[K] extends `${infer T extends keyof Values}?` ? Values[T] : never };
type Kind = keyof typeof shapes;
export type VoiceEvent = { [K in Kind]: { type: K } & Fields<typeof shapes[K]> }[Kind];

function valid(rule: string, value: unknown, transport: Transport): boolean {
  switch (rule) {
    case 'nullable': return value === null || typeof value === 'string';
    case 'string': return typeof value === 'string';
    case 'strings': return Array.isArray(value) && value.every(s => typeof s === 'string');
    case 'bool': return typeof value === 'boolean';
    case 'number': return Number.isFinite(value);
    case 'object': return !!value && typeof value === 'object' && !Array.isArray(value);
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
  if (!Object.hasOwn(shapes, type)) return null;
  if (policy === 'strict' && 'version' in input && input.version !== 1) throw Error('version');
  if (type === 'offer') {
    if ('conv_name' in input && !valid('nullable', input.conv_name, transport)) throw Error('invalid');
    if ('session_id' in input && typeof input.session_id !== 'string') throw Error('invalid');
  }
  const result: Record<string, unknown> = { type };
  const fields: Record<string, string> = { ...shapes[type as Kind] };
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
  if (type === 'start' && (result.mode !== 'live' || result.liveCallSave !== 'off')) throw Error('invalid');
  return result as VoiceEvent;
}

export function encodeVoice(event: VoiceEvent, transport: Transport): VoiceEvent {
  const wire = decodeVoice(event, transport);
  if (!wire) throw Error('invalid');
  return wire;
}
