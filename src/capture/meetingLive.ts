// Observe the recorder. Nothing in the recording path awaits these extras.
import * as emptyChat from '../emptyChat.ts';
import * as plusMenu from '../composerPlusMenu.ts';
import * as settings from '../settings.ts';
import { cameraGrace } from './cameraGrace.ts';
import { frameBuffer } from './frameBuffer.ts';
import { getCaptureState, prepareMeetingAgent, type CaptureUiState } from './recorder.ts';
import { routeMeetingReconnect } from '../status.ts';
import { toast } from '../toast.ts';
import { icon } from '../ui/icons.ts';
import { apiUrl } from '../apiBase.ts';
import { agentRoleLabel } from '../config.ts';
import * as caps from '../speechCapabilities.ts';
import { availableStyles } from '../audio/realtime/callStyle.ts';
import { joinMeeting } from '../audio/realtime/meetingAgent.ts';
import * as camera from '../audio/realtime/liveCamera.ts';
import * as agentPresence from '../audio/realtime/agentPresence.ts';

export const MEETING_STATUS = 'parley:meeting-status';
const preference = 'parley.meetingMode';

export function initMeetingLive(start: (includeAgent?: boolean, onAccepted?: () => void) => void): () => void {
  const controls = document.getElementById('meeting-controls');
  if (!controls || !document.getElementById('meeting-menu')) {
    // An older cached shell must still be able to start a recording.
    emptyChat.onRecordMeeting(() => start());
    plusMenu.onRecordMeeting(() => start());
    return start;
  }
  const cameraButton = document.querySelector<HTMLButtonElement>('#meeting-camera')!;
  const choices = document.querySelectorAll<HTMLButtonElement>('[data-meeting-mode]');
  const menu = document.getElementById('meeting-menu')!;
  const caret = document.getElementById('meeting-options')!;
  const landing = caret.parentElement!;
  let plus: HTMLElement | null = null;
  const confirm = menu.querySelector<HTMLButtonElement>('#meeting-confirm');
  // Move the same controls between anchors, preserving their state and listeners.
  function closeMenu(): void {
    menu.hidden = true;
    caret.setAttribute('aria-expanded', 'false');
    if (menu.parentElement !== landing) landing.append(menu);
    if (confirm) confirm.hidden = true;
  }
  function openMenu(composer: boolean): void {
    if (composer && plus && confirm) {
      plus.parentElement!.append(menu);
      confirm.hidden = false;
    }
    caret.setAttribute('aria-expanded', String(!composer));
    menu.hidden = false;
    (composer ? confirm : menu.querySelector<HTMLButtonElement>('[role=radio][aria-checked=true]'))?.focus();
  }
  caret.addEventListener('click', () => menu.hidden ? openMenu(false) : closeMenu());
  plusMenu.onRecordMeeting(anchor => {
    plus = anchor;
    if (confirm && plus) openMenu(true);
    else startSelected();
  });
  document.addEventListener('pointerdown', e => {
    if (!menu.hidden && !menu.contains(e.target as Node) && !caret.contains(e.target as Node)) closeMenu();
  });
  menu.addEventListener('focusout', e => {
    if (e.relatedTarget && !menu.contains(e.relatedTarget as Node) && e.relatedTarget !== caret) closeMenu();
  });
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const trigger = menu.parentElement === landing ? caret : plus;
      closeMenu();
      trigger?.focus();
    } else if (e.key === 'Enter' && menu.parentElement !== landing) {
      e.preventDefault();
      startSelected();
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

  const speech = menu.querySelector<HTMLElement>('#meeting-speak-options');
  const modes = menu.querySelectorAll<HTMLInputElement>('input[name="meeting-speak-mode"]');
  modes.forEach(input => {
    input.onchange = () => settings.set('meetingAgentSpeak', input.value);
  });
  const join = document.querySelector<HTMLElement>('#meeting-join')!;
  let inviteAgent = false;
  const invite = document.querySelector<HTMLButtonElement>('#meeting-invite')!;
  const speak = document.querySelector<HTMLSelectElement>('#meeting-speak')!;
  speak.onchange = () => settings.set('meetingAgentSpeak', speak.value);
  const voice = document.querySelector<HTMLButtonElement>('#meeting-voice')!;
  const available = () => availableStyles(caps.get()).includes('realtime');
  let startedAt = 0;
  let joined = false;
  let channel: RTCDataChannel | undefined;
  let useCamera = false;
  let videoSession: AbortController | undefined;
  const grace = cameraGrace(releaseCamera);
  function releaseCamera(): void {
    grace.clear();
    videoSession?.abort();
    videoSession = undefined;
  }
  let peer: AbortController | undefined;
  const refresh = () => {
    join.hidden = !available();
    join.querySelector('.mic-toggle-label')!.textContent = 'Include ' + agentRoleLabel().toLowerCase();
    if (speech) {
      speech.hidden = join.hidden || !inviteAgent;
      speech.querySelector('legend')!.textContent = agentRoleLabel() + ' speaks';
      modes.forEach(input => { input.checked = input.value === settings.get().meetingAgentSpeak; });
    }
    invite.hidden = !chat || (!joined && !available());
    invite.setAttribute('aria-pressed', String(joined));
    invite.title = (joined ? 'Remove ' : 'Include ') + agentRoleLabel().toLowerCase();
    voice.hidden = !joined || !session || !chat;
    speak.hidden = voice.hidden;
    speak.value = settings.get().meetingAgentSpeak;
    voice.title = (voice.getAttribute('aria-pressed') === 'true' ? 'Unmute ' : 'Mute ') + agentRoleLabel().toLowerCase();
    cameraButton.title = useCamera ? 'Turn camera off' : 'Turn camera on';
    if (cameraButton.getAttribute('aria-pressed') !== String(useCamera)) {
      cameraButton.setAttribute('aria-pressed', String(useCamera));
      cameraButton.innerHTML = icon(useCamera ? 'cameraOff' : 'videoCall');
    }
    for (const button of [invite, voice, cameraButton]) button.setAttribute('aria-label', button.title);
  };
  try { inviteAgent = localStorage.getItem('parley.meetingJoin') === '1'; } catch { /* session only */ }
  join.setAttribute('aria-checked', String(inviteAgent));
  join.addEventListener('click', () => {
    inviteAgent = !inviteAgent;
    join.setAttribute('aria-checked', String(inviteAgent));
    refresh();
    try { localStorage.setItem('parley.meetingJoin', inviteAgent ? '1' : '0'); } catch { /* session only */ }
  });
  let connectionLost = false;
  let agentStatus = 'Live transcript';
  function status(message: string): void {
    agentStatus = message;
    const text = connectionLost && message === 'Live transcript' ? 'Chat reconnecting…' : message;
    window.dispatchEvent(new CustomEvent(MEETING_STATUS, { detail: { captureId, text } }));
  }
  let restorePreview: (() => void) | undefined;
  function switchPeer(withAgent: boolean, reason?: string): void {
    peer?.abort();
    joined = withAgent;
    if (!joined) voice.setAttribute('aria-pressed', 'false');
    refresh();
    if (!session) return;
    peer = new AbortController();
    const signal = peer.signal;
    status(reason ? `${agentRoleLabel()} unavailable (${reason})`
      : joined ? agentRoleLabel() + ' connecting…' : 'Live transcript');
    if (joined && chat && captureId) {
      // The recording event reconnects the requested peer after a restart.
      const source = prepareMeetingAgent();
      if (source === 'restarting') return;
      agentPresence.open('meeting', () => setCamera(!useCamera));
      restorePreview?.();
      joinMeeting(signal, captureId, {
        shareMic: source === 'clone', chat, startedAt, name: agentRoleLabel(),
        muted: voice.getAttribute('aria-pressed') === 'true',
        onMuteToggle: toggle => voice.addEventListener('click', toggle, { signal }),
        onMuted: muted => { voice.setAttribute('aria-pressed', String(muted)); refresh(); },
        indicate: (kind, on) => voice.classList.toggle(kind, on),
        onChannel: current => { channel = current; },
        status,
        unavailable: reason => switchPeer(false, reason),
      });
    } else agentPresence.hide('meeting');
  }
  invite.addEventListener('click', () => switchPeer(!joined));
  window.addEventListener(caps.CHANGED_EVENT, refresh);
  window.addEventListener('parley:settings-changed', refresh);
  window.addEventListener('parley:agent-profile', refresh);
  function setCamera(on: boolean): void {
    if (!session) return;
    releaseCamera();
    useCamera = on;
    refresh();
    if (!on) return;
    videoSession = new AbortController();
    startVideo(getCaptureState(), videoSession.signal, () => channel, restore => { restorePreview = restore; }, () => {
      useCamera = false;
      refresh();
    });
  }
  cameraButton.addEventListener('click', () => setCamera(!useCamera));
  function startSelected(): void {
    closeMenu();
    const state = getCaptureState();
    if (state.active || state.phase === 'starting') return;
    const includeAgent = inviteAgent && available();
    start(includeAgent, () => {
      useCamera = video;
      joined = includeAgent;
    });
  }
  confirm?.addEventListener('click', startSelected);
  emptyChat.onRecordMeeting(startSelected);

  let captureId: string | null = null;
  let chat: string | null = null;
  let session: AbortController | undefined;
  refresh();
  window.addEventListener('parley:capture-state', event => {
    const state = (event as CustomEvent<CaptureUiState>).detail;
    if (!state.active || state.engine !== 'web' || state.phase !== 'recording') {
      if (session) routeMeetingReconnect();
      controls.hidden = true;
      // Reacquiring the recorder mic invalidates its peer, not the camera.
      if (state.active && state.engine === 'web' && state.phase === 'interrupted' && state.captureId === captureId) {
        // Bound the time the camera can remain open with controls hidden.
        if (videoSession) grace.interrupt();
      } else releaseCamera();
      peer?.abort();
      session?.abort();
      agentPresence.hide('meeting');
      voice.hidden = true;
      session = undefined;
      if (!state.active) {
        if (state.phase !== 'starting') {
          useCamera = joined = false;
          voice.setAttribute('aria-pressed', 'false');
        }
      }
      return;
    }
    if (session) {
      if (chat !== state.chatId) { chat = state.chatId; switchPeer(joined); }
      return;
    }
    if (captureId !== state.captureId) releaseCamera();
    startedAt = state.startedAt;
    captureId = state.captureId;
    chat = state.chatId;
    session = new AbortController();
    const signal = session.signal;
    grace.recording(signal);
    queueMicrotask(() => {
      if (signal.aborted) return;
      controls.hidden = false;
      routeMeetingReconnect(lost => { connectionLost = lost; status(agentStatus); });
      switchPeer(joined);
      if (useCamera && !videoSession) setCamera(true);
    });
  });
  return startSelected;
}

function startVideo(state: CaptureUiState, signal: AbortSignal,
  meetingChannel: () => RTCDataChannel | undefined, remember: (restore?: () => void) => void, disable: () => void): void {
  const url = apiUrl('/api/parley/captures/' + encodeURIComponent(state.captureId!) + '/frames');
  const actions = {
    switchCamera: (id?: string) => { void camera.switchCamera(id).catch(cameraOff); },
  };
  function cameraOff(): void {
    if (!signal.aborted) camera.stop();
  }
  let lastSaved = 0;
  let waiting = 'Saving frames…';
  const timer = setInterval(() => agentPresence.setSending(camera.isSending(lastSaved, Date.now()), waiting), 1000);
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
      if (!stream) {
        remember();
        return agentPresence.preview(null);
      }
      const mirrored = camera.mirroredFor(camera.currentFacing());
      let canSwitch = false;
      const restore = () => agentPresence.preview(stream, actions, { mirrored, canSwitch });
      remember(restore);
      restore();
      agentPresence.setSending(false);
      void camera.videoInputs().then(ids => {
        if (stream.active && !signal.aborted && ids.length > 1) {
          canSwitch = true;
          restore();
        }
      });
    },
    uploadFrame: frameBuffer(async (body, takenAt) => {
      // Same wall-relative clock as segment t0 and marks.
      const t = Math.max(0, takenAt - state.startedAt);
      try {
        const res = await fetch(url + '?t_ms=' + t, {
          method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        if (signal.aborted) return;
        if ([400, 409, 413, 415].includes(res.status)) {
          waiting = 'Frame rejected';
          return; // Skip this frame so the queue can advance.
        }
        if (!res.ok) throw new Error('Frame upload failed');
        lastSaved = Date.now();
        waiting = 'Waiting for frames…';
        agentPresence.setSending(true);
      } catch (error) {
        // Includes 404 while the uploader is still registering the capture.
        waiting = 'Retrying frames…';
        throw error;
      }
    }),
  }).catch(cameraOff);
}
