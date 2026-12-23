import type { liveProfile } from './rtcVoiceLink.ts';
import type { CallMode } from './realtime.ts';
import type { LiveCallSave } from './callStyle.ts';

type Profile = ReturnType<typeof liveProfile>;
type Local = RTCSessionDescriptionInit | null;

export function callOffer(local: Local, options: {
  mode: CallMode; profile?: Profile; liveCallSave: LiveCallSave; echoCancelled: boolean;
  sessionId?: string | null; chatId?: string | null; keyterms: string[]; voice: string;
}) {
  const { mode, profile, liveCallSave, sessionId, chatId, keyterms, voice, echoCancelled } = options;
  return {
    sdp: local?.sdp ?? '', type: local?.type ?? 'offer', mode,
    ...(mode === 'live' ? { liveCallSave, ...profile } : {}),
    conv_name: sessionId || null, keyterms,
    ...(voice && { voice }), ...(chatId && { chat_id: chatId }),
    ...(mode === 'live' && { echoCancelled }),
  };
}

export function meetingOffer(local: Local, profile: Profile, captureId: string,
  elapsed: number, echoCancelled: boolean, chat: string) {
  return {
    type: 'offer', capture_id: captureId, recorder_ms: Math.max(0, elapsed),
    sdp: local?.sdp, mode: 'live', meeting: profile.agentLabel || 'Agent', echoCancelled,
    ...profile, chat_id: chat, liveCallSave: 'off',
  };
}
