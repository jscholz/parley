// Observe the recorder. Nothing in the recording path awaits these extras.
import { getCaptureState, type CaptureUiState } from './recorder.ts';
import { apiUrl } from '../apiBase.ts';
import * as settings from '../settings.ts';
import { viewedId } from '../switchController.ts';
import { liveTranscription } from '../audio/realtime/callStyle.ts';
import { streamCaptions } from '../audio/realtime/meetingCaptions.ts';
import * as camera from '../audio/realtime/liveCamera.ts';
import * as selfView from '../audio/realtime/selfView.ts';

const preference = 'parley.meetingMode';

export function initMeetingLive(start: () => void): void {
  const panel = document.getElementById('meeting-live');
  if (!panel) {
    // An older cached shell must still be able to start a recording.
    document.getElementById('empty-chat-record')?.addEventListener('click', start);
    return;
  }
  const label = panel.querySelector<HTMLElement>('.meeting-status')!;
  const lines = panel.querySelector<HTMLElement>('.meeting-lines')!;
  const interim = lines.querySelector<HTMLElement>('.meeting-interim')!;
  const choices = document.querySelectorAll<HTMLButtonElement>('[data-meeting-mode]');
  let video = false;
  function select(on: boolean): void {
    video = on;
    choices.forEach(b => b.setAttribute('aria-pressed', String((b.dataset.meetingMode === 'video') === video)));
  }
  try { select(localStorage.getItem(preference) === 'video'); } catch { /* device storage disabled */ }
  choices.forEach(b => b.addEventListener('click', () => {
    select(b.dataset.meetingMode === 'video');
    try { localStorage.setItem(preference, video ? 'video' : 'audio'); } catch { /* session only */ }
  }));

  // Only the landing button can opt into camera access. In particular,
  // an agent-initiated start must never inherit a device's Video choice.
  let useCamera = false;
  document.getElementById('empty-chat-record')?.addEventListener('click', () => {
    useCamera = video;
    start();
  });

  let chat: string | null = null;
  let session: AbortController | undefined;
  const visibility = () => {
    panel.hidden = !session || chat !== viewedId() || !chat;
    if (!panel.hidden) lines.scrollTop = lines.scrollHeight;
  };
  window.addEventListener('parley:view-committed', visibility);
  function append(text: string, final: boolean): void {
    const follow = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 32;
    interim.textContent = final ? '' : text;
    if (final && text) {
      const row = document.createElement('div');
      row.textContent = text;
      lines.insertBefore(row, interim);
    }
    if (follow) lines.scrollTop = lines.scrollHeight;
  }

  window.addEventListener('parley:capture-state', event => {
    const state = (event as CustomEvent<CaptureUiState>).detail;
    if (!state.active || state.engine !== 'web' || state.phase !== 'recording') {
      session?.abort();
      session = undefined;
      panel.hidden = true;
      interim.textContent = '';
      if (!state.active) {
        lines.replaceChildren(interim);
        if (state.phase !== 'starting') useCamera = false;
      }
      return;
    }
    if (session) {
      if (chat !== state.chatId) { chat = state.chatId; visibility(); }
      return;
    }
    chat = state.chatId;
    session = new AbortController();
    const signal = session.signal;
    visibility();
    const status = (text: string) => {
      if (!signal.aborted && label.textContent !== text) label.textContent = text;
    };
    const cameraStatus = panel.querySelector<HTMLElement>('.meeting-camera-status')!;
    cameraStatus.textContent = '';
    status('Connecting live transcript…');
    queueMicrotask(() => {
      if (signal.aborted) return;
      if (liveTranscription(settings.get())) streamCaptions(signal, status, append);
      else status('Live transcription off');
      if (useCamera) startVideo(state, signal, () => {
        useCamera = false;
        cameraStatus.textContent = 'Camera unavailable';
      }, () => { useCamera = false; });
    });
  });
}

function startVideo(state: CaptureUiState, signal: AbortSignal, unavailable: () => void, disable: () => void): void {
  const url = apiUrl('/api/parley/captures/' + encodeURIComponent(state.captureId!) + '/frames');
  const actions = {
    switchCamera: () => { void camera.switchCamera().catch(cameraOff); },
    cameraOff,
  };
  const offBtn = document.querySelector<HTMLButtonElement>('#meeting-live .meeting-camera-off');
  function cameraOff(): void {
    if (offBtn) offBtn.hidden = true;
    if (signal.aborted) return;
    disable();
    camera.stop();
  }
  if (offBtn) {
    offBtn.onclick = () => cameraOff();
    signal.addEventListener('abort', () => { offBtn.hidden = true; }, { once: true });
  }
  const timer = setInterval(() => selfView.setSending(camera.isSending(camera.lastFrameSentAt(), Date.now())), 1000);
  signal.addEventListener('abort', () => {
    clearInterval(timer);
    camera.stop();
  }, { once: true });
  void camera.start({
    onError: unavailable,
    onState: on => {
      if (!on) {
        clearInterval(timer);
        if (!signal.aborted) disable();
      }
    },
    onPreview: stream => {
      if (!stream) { if (offBtn) offBtn.hidden = true; return selfView.hide(); }
      if (offBtn) offBtn.hidden = false;
      const mirrored = camera.mirroredFor(camera.currentFacing());
      selfView.show(stream, actions, { mirrored, canSwitch: false, meeting: true });
      selfView.setSending(false);
      void camera.videoInputs().then(ids => {
        if (stream.active && !signal.aborted && ids.length > 1)
          selfView.show(stream, actions, { mirrored, canSwitch: true, meeting: true });
      });
    },
    onFrameSent: () => selfView.setSending(true),
    uploadFrame: async (body, takenAt) => {
      if (!getCaptureState().registered) throw new Error('Waiting for capture registration');
      // Same wall-relative clock as segment t0 and marks.
      const t = Math.max(0, takenAt - state.startedAt);
      const res = await fetch(url + '?t_ms=' + t, {
        method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      if (!res.ok) throw new Error('Frame upload failed');
    },
  }).catch(cameraOff);
}
