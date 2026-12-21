// Observe the recorder. Nothing in the recording path awaits these extras.
import { getCaptureState, type CaptureUiState } from './recorder.ts';
import { toast } from '../toast.ts';
import { icon } from '../ui/icons.ts';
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
  const controls = document.getElementById('meeting-controls')!;
  const cameraButton = document.querySelector<HTMLButtonElement>('#meeting-camera')!;
  const label = controls.querySelector<HTMLElement>('.meeting-status')!;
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
  let channel: RTCDataChannel | undefined;
  let useCamera = false;
  let videoSession: AbortController | undefined;
  let peer: AbortController | undefined;
  const refresh = () => {
    join.hidden = !available();
    join.querySelector('span')!.textContent = getAgentLabel() + ' joins';
    invite.hidden = !chat || (!joined && !available());
    invite.setAttribute('aria-pressed', String(joined));
    invite.title = (joined ? 'Remove ' : 'Invite ') + getAgentLabel();
    voice.hidden = !joined || !session || !chat;
    voice.title = (voice.getAttribute('aria-pressed') === 'true' ? 'Unmute ' : 'Mute ') + getAgentLabel();
    cameraButton.title = useCamera ? 'Turn camera off' : 'Turn camera on';
    if (cameraButton.getAttribute('aria-pressed') !== String(useCamera)) {
      cameraButton.setAttribute('aria-pressed', String(useCamera));
      cameraButton.innerHTML = icon(useCamera ? 'cameraOff' : 'videoCall');
    }
    for (const button of [invite, voice, cameraButton]) button.setAttribute('aria-label', button.title);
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
      if (signal.aborted || label.textContent === text) return;
      label.textContent = label.title = text;
      label.dataset.live = String(text === 'Live transcript');
    };
    status('Connecting live transcript…');
    if (joined && chat) {
      streamCaptions(signal, status, captions ? append : () => {}, {
        chat, name: getAgentLabel(), button: voice, refresh,
        onChannel: current => { channel = current; },
        unavailable: () => {
          switchPeer(false);
          toast(getAgentLabel() + ' unavailable', 'err');
        },
      });
    } else if (captions) streamCaptions(signal, status, append);
  }
  invite.onclick = () => switchPeer(!joined);
  window.addEventListener(caps.CHANGED_EVENT, refresh);
  function setCamera(on: boolean): void {
    if (!session) return;
    videoSession?.abort();
    useCamera = on;
    refresh();
    if (!on) return;
    videoSession = new AbortController();
    startVideo(getCaptureState(), videoSession.signal, () => channel, () => {
      useCamera = false;
      refresh();
    });
  }
  cameraButton.onclick = () => setCamera(!useCamera);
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
      controls.hidden = true;
      videoSession?.abort();
      peer?.abort();
      session?.abort();
      voice.hidden = true;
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
    queueMicrotask(() => {
      if (signal.aborted) return;
      controls.hidden = false;
      switchPeer(joined);
      if (useCamera) setCamera(true);
    });
  });
}

function startVideo(state: CaptureUiState, signal: AbortSignal,
  meetingChannel: () => RTCDataChannel | undefined, disable: () => void): void {
  const url = apiUrl('/api/parley/captures/' + encodeURIComponent(state.captureId!) + '/frames');
  const actions = {
    switchCamera: () => { void camera.switchCamera().catch(cameraOff); },
  };
  function cameraOff(): void {
    if (!signal.aborted) camera.stop();
  }
  const timer = setInterval(() => selfView.setSending(camera.isSending(camera.lastFrameSentAt(), Date.now())), 1000);
  signal.addEventListener('abort', () => {
    clearInterval(timer);
    camera.stop();
  }, { once: true });
  void camera.start({
    meetingChannel,
    onError: () => toast('Camera unavailable', 'err'),
    onState: on => {
      if (!on) {
        clearInterval(timer);
        if (!signal.aborted) disable();
      }
    },
    onPreview: stream => {
      if (!stream) return selfView.hide();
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
