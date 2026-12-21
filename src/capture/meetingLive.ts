// Observe the recorder. Nothing in the recording path awaits these extras.
import { getCaptureState, type CaptureUiState } from './recorder.ts';
import { apiUrl } from '../apiBase.ts';
import * as settings from '../settings.ts';
import { viewedId } from '../switchController.ts';
import { getAgentLabel } from '../config.ts';
import * as caps from '../speechCapabilities.ts';
import { availableStyles, liveTranscription } from '../audio/realtime/callStyle.ts';
import { streamCaptions } from '../audio/realtime/meetingCaptions.ts';
import * as camera from '../audio/realtime/liveCamera.ts';
import * as selfView from '../audio/realtime/selfView.ts';

const preference = 'parley.meetingMode';

export function initMeetingLive(start: () => void): void {
  const panel = document.getElementById('meeting-live');
  if (!panel || !document.getElementById('meeting-menu')) {
    // An older cached shell must still be able to start a recording.
    document.getElementById('empty-chat-record')?.addEventListener('click', start);
    return;
  }
  const label = panel.querySelector<HTMLElement>('.meeting-status')!;
  const lines = panel.querySelector<HTMLElement>('.meeting-lines')!;
  const interim = lines.querySelector<HTMLElement>('.meeting-interim')!;
  const choices = document.querySelectorAll<HTMLButtonElement>('[data-meeting-mode]');
  const menu = document.getElementById('meeting-menu')!;
  const caret = document.getElementById('meeting-options')!;
  function showMenu(open: boolean): void {
    menu.hidden = !open;
    caret.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector<HTMLButtonElement>('[role=radio][aria-checked=true]')?.focus();
  }
  caret.onclick = () => showMenu(!!menu.hidden);
  document.addEventListener('pointerdown', e => {
    if (!menu.hidden && !caret.parentElement!.contains(e.target as Node)) showMenu(false);
  });
  caret.parentElement!.addEventListener('focusout', e => {
    if (e.relatedTarget && !caret.parentElement!.contains(e.relatedTarget as Node)) showMenu(false);
  });
  caret.parentElement!.addEventListener('keydown', e => {
    if (!menu.hidden && e.key === 'Escape') {
      showMenu(false);
      caret.focus();
    }
  });
  let video = false;
  function select(on: boolean): void {
    video = on;
    document.getElementById('meeting-start-label')!.textContent = video ? 'Record a video meeting' : 'Record a meeting';
    document.getElementById('meeting-video-icon')!.hidden = !video;
    document.getElementById('meeting-audio-icon')!.hidden = video;
    choices.forEach(b => {
      const checked = (b.dataset.meetingMode === 'video') === video;
      b.setAttribute('aria-checked', String(checked));
      b.tabIndex = checked ? 0 : -1;
    });
  }
  try { video = localStorage.getItem(preference) === 'video'; } catch { /* device storage disabled */ }
  select(video);
  choices.forEach(b => b.addEventListener('keydown', e => {
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const other = choices[video ? 0 : 1];
    other.click();
    other.focus();
  }));
  choices.forEach(b => b.addEventListener('click', () => {
    select(b.dataset.meetingMode === 'video');
    try { localStorage.setItem(preference, video ? 'video' : 'audio'); } catch { /* session only */ }
  }));

  // Only starts from the landing button inherit this device’s choices.
  const join = document.querySelector<HTMLElement>('#meeting-join')!;
  let inviteAgent = false;
  const invite = document.querySelector<HTMLButtonElement>('#meeting-invite')!;
  const voice = document.querySelector<HTMLButtonElement>('#meeting-voice')!;
  const available = () => availableStyles(caps.get()).includes('realtime');
  let joined = false;
  let peer: AbortController | undefined;
  const refresh = () => {
    join.hidden = !available();
    join.querySelector('span')!.textContent = getAgentLabel() + ' joins';
    invite.hidden = !joined && !available();
    invite.textContent = (joined ? 'Remove ' : 'Invite ') + getAgentLabel();
    voice.hidden = !joined || !session || !chat;
    voice.querySelector('span')!.textContent =
      (voice.getAttribute('aria-pressed') === 'true' ? 'Unmute ' : 'Mute ') + getAgentLabel();
  };
  try { inviteAgent = localStorage.getItem('parley.meetingJoin') === '1'; } catch { /* session only */ }
  join.setAttribute('aria-checked', String(inviteAgent));
  join.onclick = () => {
    inviteAgent = !inviteAgent;
    join.setAttribute('aria-checked', String(inviteAgent));
    try { localStorage.setItem('parley.meetingJoin', inviteAgent ? '1' : '0'); } catch { /* session only */ }
  };
  function switchPeer(withAgent: boolean): void {
    peer?.abort();
    interim.textContent = '';
    joined = withAgent;
    if (!joined) voice.setAttribute('aria-pressed', 'false');
    refresh();
    if (!session) return;
    peer = new AbortController();
    const signal = peer.signal;
    const captions = liveTranscription(settings.get());
    const status = (message: string) => {
      const text = captions ? message : 'Live transcription off';
      if (!signal.aborted && label.textContent !== text) label.textContent = text;
    };
    status('Connecting live transcript…');
    if (joined && chat) {
      streamCaptions(signal, status, captions ? append : () => {}, {
        chat, name: getAgentLabel(), button: voice,
        unavailable: () => {
          switchPeer(false);
          agentStatus.textContent = getAgentLabel() + ' unavailable';
        },
      });
    } else if (captions) streamCaptions(signal, status, append);
  }
  const agentStatus = document.createElement('div');
  agentStatus.className = 'meeting-status-agent';
  invite.after(agentStatus);
  invite.onclick = () => {
    agentStatus.textContent = '';
    switchPeer(!joined);
  };
  window.addEventListener(caps.CHANGED_EVENT, refresh);
  let useCamera = false;
  document.getElementById('empty-chat-record')?.addEventListener('click', () => {
    showMenu(false);
    useCamera = video;
    joined = inviteAgent && available();
    start();
  });

  let chat: string | null = null;
  let session: AbortController | undefined;
  refresh();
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
      peer?.abort();
      session?.abort();
      voice.hidden = true;
      agentStatus.textContent = '';
      session = undefined;
      panel.hidden = true;
      interim.textContent = '';
      if (!state.active) {
        lines.replaceChildren(interim);
        if (state.phase !== 'starting') {
          useCamera = joined = false;
          voice.setAttribute('aria-pressed', 'false');
        }
      }
      return;
    }
    if (session) {
      if (chat !== state.chatId) { chat = state.chatId; visibility(); switchPeer(joined); }
      return;
    }
    chat = state.chatId;
    session = new AbortController();
    const signal = session.signal;
    visibility();
    const cameraStatus = panel.querySelector<HTMLElement>('.meeting-camera-status')!;
    cameraStatus.textContent = '';
    queueMicrotask(() => {
      if (signal.aborted) return;
      switchPeer(joined);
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
