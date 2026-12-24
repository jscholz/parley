/**
 * @fileoverview Makes Settings and the call menu a function of the speech
 * setup: applies speechCapabilities.ts to the DOM.
 *
 *  - Rows marked `data-speech-needs="<feature>"` (index.html) are hidden
 *    when the current provider does not make that feature meaningful.
 *    Hidden, not greyed, and the stored value is untouched.
 *  - If that hid something in Settings, one quiet line says why and links
 *    to Voice services.
 *  - With no speech provider at all, the Voice section is a single row
 *    pointing at Voice services (unless this device uses its own on-device
 *    engines, whose rows are not dead).
 *  - The server voice picker lists the CURRENT provider's voices and stores
 *    the choice per provider.
 *
 * Re-applied whenever the speech document changes (a Voice services save
 * answers with it), on settings changes, and when Settings opens — never
 * needs a reload.
 */
import * as caps from './speechCapabilities.ts';
import { speechSummary } from './settings/voiceSummary.ts';
import type { SpeechFeature } from './speechCapabilities.ts';

interface Deps {
  get: () => any;
  set: (key: string, value: any) => void;
  openVoiceServices: () => void;
}

let deps: Deps | null = null;

const VOICE_GROUPS = ['voice-input', 'voice-output', 'voice-phrases'];

function fillVoicePicker(sel: HTMLSelectElement, s: any): void {
  const e = caps.get();
  const p = caps.voiceProvider(e);
  if (!e || !p || !p.voices.length) return;      // unknown, or no list: leave the markup as it is
  const want = caps.storedVoice(e, s);
  const key = `${p.id}|${p.voices.map((v) => v.id).join(',')}`;
  if (sel.dataset.voicesFor !== key) {
    sel.innerHTML = '';
    if (p.id !== caps.READ_ALOUD_PROVIDER) {
      const d = document.createElement('option');
      d.value = ''; d.textContent = 'Default';
      sel.appendChild(d);
    }
    for (const v of p.voices) {
      const o = document.createElement('option');
      o.value = v.id; o.textContent = v.label;
      sel.appendChild(o);
    }
    sel.dataset.voicesFor = key;
    sel.dataset.voiceProvider = p.id;
  }
  sel.value = [...sel.options].some((o) => o.value === want) ? want : (sel.options[0]?.value ?? '');
  const hint = document.getElementById('set-voice-hint');
  if (hint) hint.textContent = e.tts ? `${p.label} voices, heard in calls` : `${p.label} voices, for reading replies aloud`;
}

/** Apply the current speech setup to Settings and the call menu. */
export function apply(): void {
  if (!deps || typeof document === 'undefined') return;
  const e = caps.get();
  const s = deps.get();
  let hiddenInSettings = 0;
  document.querySelectorAll<HTMLElement>('[data-speech-needs]').forEach((el) => {
    const off = !caps.supports(e, el.dataset.speechNeeds as SpeechFeature);
    el.classList.toggle('speech-off', off);
    if (off && el.closest('#settings')) hiddenInSettings += 1;
  });

  // Nothing set up on the server, and this device is not on its own engines.
  const none = caps.nothingConfigured(e) && s.streamingEngine !== 'local' && s.ttsEngine !== 'local';
  for (const section of VOICE_GROUPS) {
    document.querySelector<HTMLElement>(`.settings-group[data-section="${section}"]`)?.classList.toggle('speech-none', none);
  }
  const summary = document.getElementById('speech-to-text-value');
  if (summary) summary.textContent = speechSummary(s.streamingEngine, e ? e.stt?.label ?? null : undefined);
  const setup = document.getElementById('speech-setup-open');
  if (setup) setup.textContent = e?.stt ? 'Change' : 'Set up';
  const pointer = document.getElementById('speech-setup-hint');
  if (pointer) pointer.hidden = !none;
  const hint = document.getElementById('speech-depends-hint');
  if (hint) hint.hidden = none || hiddenInSettings === 0;

  // Name the service the "Server" engines are, instead of assuming one.
  const sttOpt = document.querySelector<HTMLOptionElement>('#set-streaming-engine option[value="server"]');
  if (sttOpt && e) sttOpt.textContent = e.stt ? `Server (${e.stt.label})` : 'Server';
  const ttsOpt = document.querySelector<HTMLOptionElement>('#set-tts-engine option[value="server"]');
  const speaker = caps.voiceProvider(e);
  if (ttsOpt && e) ttsOpt.textContent = speaker ? `Server (${speaker.label})` : 'Server';

  const picker = document.getElementById('set-voice') as HTMLSelectElement | null;
  if (picker) fillVoicePicker(picker, s);
}

/** The voice picker changed: store it for the current provider only. */
export function storePickedVoice(voiceId: string): void {
  if (!deps) return;
  const patch = caps.voicePatch(caps.get(), deps.get(), voiceId);
  for (const [k, v] of Object.entries(patch)) deps.set(k, v);
}

export function init(d: Deps): void {
  deps = d;
  window.addEventListener(caps.CHANGED_EVENT, apply);
  window.addEventListener('parley:settings-changed', apply);
  // A provider was saved in Voice services (or the model step finished):
  // ask again, so rows change without a reload.
  window.addEventListener('parley:setup-changed', () => { void caps.refresh(true).then(apply); });
  for (const id of ['speech-setup-open', 'speech-depends-open']) {
    document.getElementById(id)?.addEventListener('click', (ev) => { ev.preventDefault(); d.openVoiceServices(); });
  }
  apply();
  void caps.refresh().then(apply);
}

/** Settings is opening: make sure the answer is fresh. */
export function onSettingsOpen(): void {
  void caps.refresh(true).then(apply);
}
