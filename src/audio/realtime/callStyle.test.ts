/**
 * @fileoverview The call style picker's logic (callStyle.ts): which styles
 * a box offers (from the speech document), migration of the old synced
 * switches, the fallback when the stored style is not available, the mode
 * each style opens, and the video icon rule.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  availableStyles, legacyStyle, pickStyle, effectiveStyle, callModeFor, isVideoCall, rememberStyle, storedStyle,
  resolveStyle, callButtonLabel, CALL_STYLES, STYLE_TEXT,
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
  (globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) };
});

test('styles offered follow what the box can do', () => {
  assert.deepEqual(availableStyles(eff(['batch', 'live'], true)), ['turn-based', 'streaming', 'duplex']);
  assert.deepEqual(availableStyles(eff(['batch', 'live'])), ['turn-based', 'streaming']);
  // A duplex server and no speech-to-text at all: Duplex only.
  assert.deepEqual(availableStyles(eff(null, true)), ['duplex']);
  // Batch-only transcription: no streaming calls.
  assert.deepEqual(availableStyles(eff(['batch'])), ['turn-based']);
  // This device transcribes itself: turn-based works without a server provider.
  assert.deepEqual(availableStyles(eff(null), { streamingEngine: 'local' }), ['turn-based']);
  // Not known yet: what every older box could do; Duplex waits for the server to say.
  assert.deepEqual(availableStyles(null), ['turn-based', 'streaming']);
  assert.deepEqual(availableStyles(eff(null)), []);
});

test('migration: a device that never picked keeps what the old switches meant', () => {
  assert.equal(legacyStyle({ realtime: true, liveVoice: true }), 'duplex');
  assert.equal(legacyStyle({ realtime: false, liveVoice: true }), 'duplex');   // Live voice wins (it needed Live call on to work; now it does not)
  assert.equal(legacyStyle({ realtime: true }), 'streaming');
  assert.equal(legacyStyle({ realtime: false }), 'turn-based');
  assert.equal(legacyStyle({}), 'streaming');                                 // DEFAULTS.realtime is true
  // Read, never written: nothing is stored until the user picks.
  assert.equal(effectiveStyle(eff(['batch', 'live'], true), { realtime: false }), 'turn-based');
  assert.equal(storedStyle(), null);
  rememberStyle('duplex');
  assert.equal(storedStyle(), 'duplex');
  assert.equal(effectiveStyle(eff(['batch', 'live'], true), { realtime: false }), 'duplex', 'the pick beats the old switch');
  mem.set('parley.callStyle', 'video-chat');
  assert.equal(storedStyle(), null, 'junk in storage is no pick');
  delete (globalThis as any).localStorage;
  assert.equal(storedStyle(), null, 'no storage (private mode) is no pick');
});

test('a style the box cannot do falls back to the nearest one it can', () => {
  assert.equal(pickStyle('duplex', ['turn-based', 'streaming']), 'streaming');
  assert.equal(pickStyle('duplex', ['turn-based']), 'turn-based');
  assert.equal(pickStyle('streaming', ['turn-based', 'duplex']), 'turn-based');
  assert.equal(pickStyle('streaming', ['duplex']), 'duplex');
  assert.equal(pickStyle('turn-based', ['duplex']), 'duplex');
  assert.equal(pickStyle('turn-based', []), 'turn-based', 'nothing available: starting it reports why');
  // The bug this fixes: a duplex-only box with the old defaults (Live call ON,
  // Live voice OFF) used to need streaming speech-to-text. Now it calls in duplex.
  assert.equal(effectiveStyle(eff(null, true), { realtime: true, liveVoice: false }), 'duplex');
  assert.equal(callModeFor('duplex', {}), 'live');
});

test('the mode each style opens, and when the button is a video call', () => {
  assert.equal(callModeFor('turn-based', { tts: true }), null);
  assert.equal(callModeFor('streaming', { tts: true }), 'talk');
  assert.equal(callModeFor('streaming', { tts: true, ttsEngine: 'local' }), 'stream');
  assert.equal(callModeFor('streaming', { tts: false }), 'stream');
  assert.equal(callModeFor('duplex', { tts: false }), 'live');
  assert.equal(isVideoCall('duplex', true), true);
  assert.equal(isVideoCall('duplex', false), false);
  assert.equal(isVideoCall('streaming', true), false, 'only a duplex call sends pictures');
  assert.match(callButtonLabel('duplex', true), /video call/);
  assert.match(callButtonLabel('streaming', false), /streaming/);
  assert.deepEqual([...CALL_STYLES], ['turn-based', 'streaming', 'duplex']);
  for (const st of CALL_STYLES) assert.ok(STYLE_TEXT[st].label && STYLE_TEXT[st].sub);
});

test('resolveStyle asks the server only when the speech document is unknown', async () => {
  rememberStyle('duplex');
  let asked = 0;
  const known = eff(['batch', 'live'], true);
  assert.equal(await resolveStyle({}, () => known, async () => { asked++; return null; }), 'duplex');
  assert.equal(asked, 0);
  // Unknown at the tap: a stored Duplex is not mistaken for unavailable.
  assert.equal(await resolveStyle({}, () => null, async () => { asked++; return known; }), 'duplex');
  assert.equal(asked, 1);
  // The server cannot be asked: the older styles.
  assert.equal(await resolveStyle({}, () => null, async () => { throw new Error('offline'); }), 'streaming');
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
  assert.equal(liveEndMessage('failed', 'the live voice server is busy with other calls'), 'Live voice unavailable: the live voice server is busy with other calls');
  assert.equal(liveEndMessage('failed'), 'Live voice unavailable: server not reachable');
});
