/**
 * @fileoverview The call style picker's logic (callStyle.ts): two styles
 * (turn-based, realtime; box round 1), which a box offers, the one-time
 * migration of the old three-style pick, the fallback when the stored
 * style is not available, the mode each style opens (turn-based by the
 * Live transcription switch), the video icon rule and which menu rows show.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { liveCallOptions } from './callStyle.ts';
import {
  availableStyles, legacyStyle, pickStyle, effectiveStyle, callModeFor, isVideoCall, rememberStyle, storedStyle,
  resolveStyle, resolveCall, callButtonLabel, CALL_STYLES, STYLE_TEXT, migrateLegacyPick, migrateStoredStyle, menuRows,
  liveTranscription, LEGACY_STYLE_KEY,
} from './callStyle.ts';
import type { SpeechEffective } from '../../speechCapabilities.ts';

const eff = (stt: string[] | null, live = false): SpeechEffective => ({
  stt: stt ? { provider: 'p', label: 'P', capabilities: stt } : null,
  tts: null,
  live: { configured: live },
  read_aloud: { available: false, voices: [] },
});

let mem: Map<string, string>;
beforeEach(() => {
  mem = new Map();
  (globalThis as any).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v), removeItem: (k: string) => mem.delete(k),
  };
});

test('two styles; offered by what the box can do', () => {
  assert.deepEqual([...CALL_STYLES], ['turn-based', 'realtime']);
  assert.deepEqual(availableStyles(eff(['batch', 'live'], true)), ['turn-based', 'realtime']);
  assert.deepEqual(availableStyles(eff(['batch', 'live'])), ['turn-based']);
  // A duplex server and no speech-to-text at all: Realtime only.
  assert.deepEqual(availableStyles(eff(null, true)), ['realtime']);
  // Either kind of transcription makes turn-based possible.
  assert.deepEqual(availableStyles(eff(['batch'])), ['turn-based']);
  assert.deepEqual(availableStyles(eff(['live'])), ['turn-based']);
  assert.deepEqual(availableStyles(eff(null), { streamingEngine: 'local' }), ['turn-based']);
  // Not known yet: turn-based; Realtime waits for the server to say.
  assert.deepEqual(availableStyles(null), ['turn-based']);
  assert.deepEqual(availableStyles(eff(null)), []);
});

test('migration of the old three-style pick (once per device)', () => {
  assert.deepEqual(migrateLegacyPick('streaming'), { style: 'turn-based', live: true });
  assert.deepEqual(migrateLegacyPick('turn-based'), { style: 'turn-based', live: false });
  assert.deepEqual(migrateLegacyPick('duplex'), { style: 'realtime', live: null });
  assert.deepEqual(migrateLegacyPick('video-chat'), { style: null, live: null });
  assert.deepEqual(migrateLegacyPick(null), { style: null, live: null });
  // Applied: stored under the new key, the switch told, the old key gone.
  const set: boolean[] = [];
  mem.set(LEGACY_STYLE_KEY, 'turn-based');
  assert.deepEqual(migrateStoredStyle((on) => set.push(on)), { from: 'turn-based', style: 'turn-based', live: false });
  assert.equal(storedStyle(), 'turn-based');
  assert.deepEqual(set, [false]);
  assert.equal(mem.has(LEGACY_STYLE_KEY), false);
  assert.equal(migrateStoredStyle((on) => set.push(on)), null, 'never twice');
  // Duplex: Realtime, the switch untouched (the old dictateRealtime feeds it).
  mem.clear();
  mem.set(LEGACY_STYLE_KEY, 'duplex');
  migrateStoredStyle((on) => set.push(on));
  assert.equal(storedStyle(), 'realtime');
  assert.deepEqual(set, [false]);
  // A pick already made under the new key is not overwritten.
  mem.clear();
  rememberStyle('realtime');
  mem.set(LEGACY_STYLE_KEY, 'streaming');
  migrateStoredStyle((on) => set.push(on));
  assert.equal(storedStyle(), 'realtime');
  assert.deepEqual(set, [false, true]);
});

test('a device that never picked follows the old synced switches', () => {
  assert.equal(legacyStyle({ liveVoice: true }), 'realtime');
  assert.equal(legacyStyle({ realtime: true }), 'turn-based');
  assert.equal(legacyStyle({}), 'turn-based');
  assert.equal(effectiveStyle(eff(['batch', 'live'], true), { liveVoice: true }), 'realtime');
  assert.equal(storedStyle(), null, 'read, never written');
  rememberStyle('turn-based');
  assert.equal(effectiveStyle(eff(['batch', 'live'], true), { liveVoice: true }), 'turn-based', 'the pick beats the old switch');
  mem.set('parley.callStyle.v2', 'streaming');
  assert.equal(storedStyle(), null, 'an old value under the new key is no pick');
  delete (globalThis as any).localStorage;
  assert.equal(storedStyle(), null, 'no storage (private mode) is no pick');
});

test('a style the box cannot do falls back to the other', () => {
  assert.equal(pickStyle('realtime', ['turn-based']), 'turn-based');
  assert.equal(pickStyle('turn-based', ['realtime']), 'realtime');
  assert.equal(pickStyle('turn-based', []), 'turn-based', 'nothing available: starting it reports why');
  // A duplex-only box calls in realtime.
  assert.equal(effectiveStyle(eff(null, true), {}), 'realtime');
});

test('turn-based opens by the Live transcription switch; realtime is the live mode', () => {
  const both = eff(['batch', 'live']);
  assert.equal(liveTranscription({}), true, 'default on');
  assert.equal(callModeFor('turn-based', { tts: true }, both), 'talk', 'live on: transcribed while you speak, read aloud by the bridge');
  assert.equal(callModeFor('turn-based', { tts: true, ttsEngine: 'local' }, both), 'stream');
  assert.equal(callModeFor('turn-based', { tts: false }, both), 'stream');
  assert.equal(callModeFor('turn-based', { tts: true, dictateRealtime: false }, both), null, 'live off: Listen, transcribed when you stop');
  // What the box cannot do falls back to the other way.
  assert.equal(callModeFor('turn-based', { tts: true }, eff(['batch'])), null, 'no live transcription: batch');
  assert.equal(callModeFor('turn-based', { tts: true, dictateRealtime: false }, eff(['live'])), 'talk', 'no batch: live');
  assert.equal(callModeFor('turn-based', { tts: true }, null), 'talk', 'unknown box: as before');
  assert.equal(callModeFor('realtime', { tts: false }, both), 'live');
  assert.equal(isVideoCall('realtime', true), true);
  assert.equal(isVideoCall('realtime', false), false);
  assert.equal(isVideoCall('turn-based', true), false, 'only a realtime call sends pictures');
  assert.match(callButtonLabel('realtime', true), /video call/);
  assert.match(callButtonLabel('turn-based', false), /turn-based/);
  for (const st of CALL_STYLES) assert.ok(STYLE_TEXT[st].label && STYLE_TEXT[st].sub);
  assert.equal(STYLE_TEXT.realtime.label, 'Realtime');
});

test('menu rows: picker only with both styles; camera with realtime; the rest Advanced and turn-based only', () => {
  const both: ['turn-based', 'realtime'] = ['turn-based', 'realtime'];
  // Advanced off.
  assert.deepEqual(menuRows(both, 'turn-based', false, true), { picker: false, camera: false, speak: false, barge: false, menu: false });
  assert.deepEqual(menuRows(both, 'realtime', false, true), { picker: false, camera: true, speak: false, barge: false, menu: true });
  // No duplex server, Advanced off: nothing to show, no caret.
  assert.deepEqual(menuRows(['turn-based'], 'turn-based', false, true), { picker: false, camera: false, speak: false, barge: false, menu: false });
  // Advanced on.
  assert.deepEqual(menuRows(['turn-based'], 'turn-based', true, true), { picker: false, camera: false, speak: true, barge: true, menu: true });
  assert.deepEqual(menuRows(both, 'realtime', true, true), { picker: true, camera: true, speak: false, barge: false, menu: true },
    'realtime: no Speak replies or Barge (the voice model owns both)');
  assert.equal(menuRows(['turn-based'], 'turn-based', true, false).barge, false, 'barge only where it can work');
  // A duplex-only box: Realtime is the only style, the camera is the menu.
  assert.deepEqual(menuRows(['realtime'], 'realtime', false, true), { picker: false, camera: true, speak: false, barge: false, menu: true });
});

test('resolveStyle asks the server only when the speech document is unknown', async () => {
  rememberStyle('realtime');
  let asked = 0;
  const known = eff(['batch', 'live'], true);
  assert.equal(await resolveStyle({}, () => known, async () => { asked++; return null; }), 'realtime');
  assert.equal(asked, 0);
  // Unknown at the tap: a stored Realtime is not mistaken for unavailable.
  assert.equal(await resolveStyle({}, () => null, async () => { asked++; return known; }), 'realtime');
  assert.equal(asked, 1);
  // The server cannot be asked: turn-based.
  assert.equal(await resolveStyle({}, () => null, async () => { throw new Error('offline'); }), 'turn-based');
  assert.deepEqual(await resolveCall({ tts: true }, () => known), { style: 'realtime', mode: 'live' });
});

import { isCallPress, liveEndMessage } from './callStyle.ts';

test('duplex #7: only a primary press places or ends a call; right-click and ctrl-click open the options', () => {
  assert.equal(isCallPress({ button: 0, pointerType: 'mouse' }), true);
  assert.equal(isCallPress({ button: 2, pointerType: 'mouse' }), false);
  assert.equal(isCallPress({ button: 1, pointerType: 'mouse' }), false);
  assert.equal(isCallPress({ button: 0, ctrlKey: true, pointerType: 'mouse' }), false);
  assert.equal(isCallPress({ button: 0, pointerType: 'touch' }), true);
  assert.equal(isCallPress({ button: 0, ctrlKey: true, pointerType: 'touch' }), true);
  assert.equal(isCallPress({}), true, 'a synthetic tap with no button is a press');
});

test('a live call ended by the server says why, plainly', () => {
  assert.match(liveEndMessage('ended', 'idle'), /nobody spoke/);
  assert.match(liveEndMessage('ended', 'max_seconds'), /time limit/);
  assert.equal(liveEndMessage('failed', 'the live voice server is busy with other calls'), 'Agent unavailable: the live voice server is busy with other calls');
  assert.equal(liveEndMessage('failed'), 'Agent unavailable: server not reachable');
});

test('privacy uses the voice model without changing the stored style', async () => {
  rememberStyle('turn-based');
  const both = eff(['live', 'batch'], true);
  assert.deepEqual(await resolveCall({ callOffRecord: true }, () => both), { style: 'realtime', mode: 'live' });
  assert.equal(effectiveStyle(both, { callOffRecord: false }), 'turn-based');
});

test('off the record takes precedence over troubleshooting', () => {
  assert.equal(liveCallOptions({}).liveCallSave, 'text');
  assert.equal(liveCallOptions({ callKeepAudio: true }).liveCallSave, 'full');
  assert.equal(liveCallOptions({ callKeepAudio: true, callOffRecord: true }).liveCallSave, 'off');
});
