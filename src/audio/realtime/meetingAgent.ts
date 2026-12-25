import { receiveVoice, voiceMessage, voiceType } from './voiceProtocol.ts';
import * as presence from './agentPresence.ts';
// One voice peer per invitation, independent of the call bar and composer.
import { meetingOffer } from './voiceOffers.ts';
import { endSpeech, receiveSpeech, tickSpeech } from '../../transcript/store.ts';
import * as mic from '../shared/capture.ts';
import { createRtcVoiceLink, liveProfile, type RtcVoiceLink } from './rtcVoiceLink.ts';

export interface MeetingAgent {
  shareMic: boolean;
  chat: string;
  startedAt: number;
  name: string;
  muted: boolean;
  onMuteToggle: (toggle: () => void) => void;
  onMuted: (muted: boolean) => void;
  indicate: (kind: 'speaking' | 'held', on: boolean) => void;
  onChannel: (channel?: RTCDataChannel) => void;
  status: (text: string) => void;
  unavailable: (reason: string) => void;
}

export function joinMeeting(
  lifetime: AbortSignal,
  captureId: string,
  agent: MeetingAgent,
): void {
  const timeoutMs = 15_000;
  const timeout = setTimeout(() => fail('connection timed out'), timeoutMs);
  let link: RtcVoiceLink | undefined;
  let closed = false;
  let stopPresence: (() => void) | undefined;
  let held: ReturnType<typeof setTimeout> | undefined;
  let audible = false;
  let ready = false;
  let asking = false;
  let recovering = false;
  let playoutUntil = 0;

  function close(): void {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    stopPresence?.();
    clearTimeout(held);
    agent.onChannel(undefined);
    agent.indicate('speaking', false);
    agent.indicate('held', false);
    endSpeech(agent.chat);
    void link?.close();
  }
  function fail(reason = "microphone unavailable"): void {
    if (closed) return;
    presence.update('meeting', 'failed');
    close();
    agent.unavailable(reason);
  }
  lifetime.addEventListener('abort', close, { once: true });

  async function connect(): Promise<void> {
    const borrowed = await mic.borrowTrack(agent.shareMic ? 'meeting' : 'meeting-server')
      .catch(() => { throw Error('microphone unavailable'); });
    const { track: input, release } = borrowed;
    if (closed) return release();
    const { chat } = agent;
    let echoCancelled: boolean;
    try {
      const echo = input.getSettings().echoCancellation;
      echoCancelled = echo === true || (agent.shareMic && (echo === 'remote-only' || echo === 'all'));
      if (!echoCancelled) console.info('[meeting] microphone is raw');
      input.onended = () => fail('microphone disconnected');
      link = createRtcVoiceLink({
        kind: 'meeting', offerTimeoutMs: timeoutMs, live: true, input, release, muted: agent.muted, blocked: () => fail('playback blocked'),
        state: state => {
          if (closed) return;
          if (state === 'disconnected') agent.status(agent.name + ' reconnecting…');
          if (state === 'connected' && link?.channel.readyState === 'open') agent.status('Live transcript');
          if (['failed', 'closed'].includes(state)) fail('connection lost');
        },
      });
    } catch (error) {
      release();
      throw error;
    }
    const { pc, channel, audio } = link;
    if (!audio) return fail('playback unavailable');
    agent.onMuteToggle(() => {
      audio.muted = !audio.muted;
      agent.onMuted(audio.muted);
      if (audio.muted) tickSpeech(chat, Date.now(), false, true);
      if (channel.readyState === 'open') channel.send(JSON.stringify(voiceMessage.mute(audio.muted)));
    });
    stopPresence = presence.watchPresence(chat, () => audio.muted ? null : link?.stream ?? null, sample => {
      const { speaking, level } = sample;
      audible = sample.audible;
      presence.update('meeting', presence.resolvePresence('meeting', {
        connected: ready, failed: false, reconnecting: recovering || pc.connectionState === 'disconnected',
        muted: audio.muted, working: asking, speaking: audible || speaking || Date.now() < playoutUntil,
      }), level);
      agent.indicate('speaking', !audio.muted && (audible || speaking));
    });
    channel.onopen = () => {
      if (closed) return;
      clearTimeout(timeout);
      ready = true;
      agent.onChannel(channel);
      agent.status('Live transcript');
      if (audio?.muted) channel.send(JSON.stringify(voiceMessage.mute(true)));
    };
    channel.onerror = channel.onclose = () => fail('connection closed');
    channel.onmessage = ({ data }) => {
      if (closed) return;
      const ev = receiveVoice(data);
      if (!ev) return;
      if (ev.type === voiceType.playout) playoutUntil = Date.now() + 300;
      if (ev.type === voiceType.interrupted || ev.type === voiceType.listening) playoutUntil = 0;
      if (ev.type === voiceType.delegation && ev.state !== 'answering') asking = ev.state === 'started';
      if (ev.type === voiceType.state) recovering = ev.state === 'reconnecting';
      if (ev.type === voiceType.state && ['failed', 'ended'].includes(ev.state)) return fail(typeof ev.detail === 'string' && ev.detail.trim() ? ev.detail.slice(0, 100) : 'session ended');
      if (ev.type === voiceType.state) agent.status(ev.state === 'reconnecting' ? agent.name + ' reconnecting…' : 'Live transcript');
      if (ev.type === voiceType.state && ev.state === 'reconnecting') {
        asking = false;
        tickSpeech(agent.chat, Date.now(), false, true);
      }
      if (ev.type === voiceType.interrupted) tickSpeech(agent.chat, Date.now(), false, true);
      if (ev.type === voiceType.held) {
        agent.indicate('held', true);
        clearTimeout(held);
        held = setTimeout(() => agent.indicate('held', false), 1100);
      }
      if (ev.type !== voiceType.transcript || typeof ev.text !== 'string') return;
      const peerId = link?.peerId;
      if (ev.role === 'assistant' && ev.item_id && peerId) {
        const item = peerId + ':' + ev.item_id;
        receiveSpeech(agent.chat, 'live_dc_' + item, item, ev as Parameters<typeof receiveSpeech>[3], Date.now(), audible);
      }
    };
    await link.negotiate(local => meetingOffer(local, liveProfile(), captureId,
      Date.now() - agent.startedAt, echoCancelled, chat));
  }
  void connect().catch(error => fail(/^voice server |^microphone unavailable$/.test(error?.message) ? error.message : 'connection failed'));
}
