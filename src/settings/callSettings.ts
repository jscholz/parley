/**
 * @fileoverview Settings › Voice › Calls (box round 1): the same model as
 * the call options menu (main.ts, src/audio/realtime/callStyle.ts).
 *
 *   Call style          per device; shown only when the box can do both
 *   Live transcription  Advanced; the synced `dictateRealtime` — one switch
 *                       for the mic and turn-based calls
 *   Speak replies       Advanced; the synced `tts`
 *   Barge sensitivity   Advanced; `bargeIn` + `bargeVadThreshold` (0 = off)
 *
 * The menu and this section write the same keys and both repaint on
 * `parley:settings-changed` / `parley:call-style-changed`. Strip-only TS.
 */

import { choiceRow, callOptions } from '../ui/menuRows.ts';
import * as settings from '../settings.ts';
import * as callStyle from '../audio/realtime/callStyle.ts';
import * as speechCaps from '../speechCapabilities.ts';

let wired = false;

export function initCallSettings(): void {
  if (wired || typeof document === 'undefined') return;
  const styleRow = document.getElementById('row-call-style');
  const keep = document.getElementById('set-call-keep-audio') as HTMLInputElement | null;
  const live = document.getElementById('set-live-transcription') as HTMLInputElement | null;
  const speak = document.getElementById('set-speak-replies') as HTMLInputElement | null;
  const barge = document.getElementById('set-barge-sensitivity') as HTMLInputElement | null;
  const bargeVal = document.getElementById('set-barge-sensitivity-val');
  if (!styleRow && !live && !speak && !barge) return;
  wired = true;

  const style = styleRow && choiceRow(styleRow, 'style', 'Call style', callOptions, value => {
    callStyle.rememberStyle(value as callStyle.CallStyle);
    window.dispatchEvent(new CustomEvent('parley:call-style-changed'));
    changed();
  });
  const paint = (): void => {
    const s = settings.get() as any;
    const e = speechCaps.get();
    const available = callStyle.availableStyles(e, s);
    style?.paint(callStyle.effectiveStyle(e, s));
    style?.buttons.forEach(b => { b.disabled = !!s.callOffRecord && b.dataset.value === 'turn-based'; });
    // One style (or none): nothing to choose here either.
    if (styleRow) styleRow.hidden = available.length < 2;
    if (keep) keep.checked = s.callKeepAudio;
    if (live) live.checked = callStyle.liveTranscription(s);
    if (speak) speak.checked = !!s.tts;
    if (barge && bargeVal) {
      const sens = s.bargeIn ? settings.vadThresholdToSensitivity(s.bargeVadThreshold) : 0;
      barge.value = String(sens);
      bargeVal.textContent = sens === 0 ? 'Off' : `${sens}%`;
    }
  };
  const changed = (): void => { window.dispatchEvent(new CustomEvent('parley:settings-changed')); };

  keep?.addEventListener('change', () => { settings.set('callKeepAudio', keep.checked); changed(); });
  live?.addEventListener('change', () => { settings.set('dictateRealtime', live.checked); changed(); });
  speak?.addEventListener('change', () => { settings.set('tts', speak.checked); changed(); });
  barge?.addEventListener('input', () => {
    const sens = Number(barge.value);
    if (bargeVal) bargeVal.textContent = sens === 0 ? 'Off' : `${sens}%`;
    if (sens === 0) settings.set('bargeIn', false);
    else { settings.set('bargeIn', true); settings.set('bargeVadThreshold' as any, settings.sensitivityToVadThreshold(sens)); }
  });
  barge?.addEventListener('change', changed);

  if (style) window.addEventListener('parley:settings-closed', style.close);
  window.addEventListener('parley:settings-changed', paint);
  window.addEventListener('parley:call-style-changed', paint);
  window.addEventListener(speechCaps.CHANGED_EVENT, paint);
  paint();
}
