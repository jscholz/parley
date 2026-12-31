/**
 * @fileoverview Lockscreen / BT-headset remote-control receiver.
 *
 * The Media Session API (`navigator.mediaSession.setActionHandler`)
 * surfaces lockscreen / Control Center / headset controls for any page
 * that is actively playing audio. They feed `dispatch()`, which
 * interprets the action against current app state (call open? TTS
 * playing?).
 *
 * Action semantics:
 *   - 'stop'              → end the active call if any, else cancel
 *                           any in-flight TTS reply playback.
 *   - 'pause'             → pause active TTS reply.
 *   - 'play'              → resume paused TTS reply.
 *   - 'togglePlayPause'   → if TTS playing, pause; if paused, resume;
 *                           if idle, no-op (lockscreen affordances
 *                           need a "current track" to act on, and a
 *                           silent fallback is less surprising than
 *                           accidentally starting playback).
 */

import { log } from './util/log.ts';
import { notePlaybackStart } from './playbackAudit.ts';
import * as ttsModule from './audio/turn-based/tts.ts';
import * as webrtcControls from './audio/realtime/controls.ts';

type RemoteAction = 'play' | 'pause' | 'togglePlayPause' | 'stop';

function dispatch(action: RemoteAction | string): void {
  log(`[remote-control] action=${action}`);
  if (action === 'stop') {
    if (webrtcControls.isOpen()) {
      void webrtcControls.closeIfOpen();
      return;
    }
    try { ttsModule.cancelReplyTts('user-stop'); } catch { /* noop */ }
    return;
  }
  const ttsState = ttsModule.getState();
  if (action === 'pause' || (action === 'togglePlayPause' && ttsState === 'playing')) {
    try { ttsModule.pauseReplyTts('remote'); } catch { /* noop */ }
    return;
  }
  if (action === 'play' || (action === 'togglePlayPause' && ttsState === 'paused')) {
    // iOS sends 'play' for things that are not a person pressing play:
    // AirPods connecting, a phone call / Siri ending, CarPlay, Control
    // Center "resume". Only a reply the user paused recently may resume;
    // never a barge pause, never from idle/ended (Regression, the
    // third report of audio starting by itself).
    const d = ttsModule.remoteResumeDecision();
    if (d.ok) {
      log(`[remote-control] action=${action} → resume (${d.why})`);
      notePlaybackStart('remote-play', { reason: `${action}: ${d.why}`, replyId: ttsModule.getActiveReplyId(), ttsState, callOpen: webrtcControls.isOpen() });
      void ttsModule.resumeReplyTts();
    } else {
      log(`[remote-control] action=${action} ignored — ${d.why}`);
    }
    return;
  }
  // togglePlayPause when nothing's playing: no-op. iOS still shows the
  // play button on lockscreen because we register the handler, but
  // tapping it from a quiet state shouldn't surprise-auto-start audio.
  log(`[remote-control] action=${action} ignored — ttsState=${ttsState} callOpen=${webrtcControls.isOpen()}`);
}

let installed = false;

export function init(): void {
  if (installed) return;
  installed = true;

  // Media Session API. Available in modern Safari /
  // Chrome / Edge. Wrapped in try/catch because the API throws if a
  // particular action isn't supported (rare but defensive).
  if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
    const ms: MediaSession = (navigator as any).mediaSession;
    const safeSet = (a: MediaSessionAction, fn: () => void): void => {
      try { ms.setActionHandler(a, fn); }
      catch (e: any) { log(`[remote-control] mediaSession.setActionHandler('${a}') failed: ${e?.message || e}`); }
    };
    safeSet('play', () => dispatch('play'));
    safeSet('pause', () => dispatch('pause'));
    safeSet('stop', () => dispatch('stop'));
    // 'play' + 'pause' together cover togglePlayPause for Media Session;
    // there's no separate 'togglePlayPause' action in the web spec.
  }

  log('[remote-control] installed');
}
