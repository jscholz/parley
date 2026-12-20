import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { nothingConfigured, storedVoice, supports, voiceForCall, voicePatch, voiceProvider } from './speechCapabilities.ts';
import type { SpeechEffective } from './speechCapabilities.ts';

const AURA = [{ id: 'aura-2-thalia-en', label: 'Thalia' }, { id: 'aura-2-luna-en', label: 'Luna' }];
const OPENAI = [{ id: 'marin', label: 'Marin' }, { id: 'cedar', label: 'Cedar' }];
const eff = (over: Partial<SpeechEffective> = {}): SpeechEffective => ({
  stt: { provider: 'deepgram', label: 'Deepgram', capabilities: ['batch', 'diarize', 'interim', 'keyterms', 'live'] },
  tts: { provider: 'deepgram_aura', label: 'Deepgram Aura', capabilities: ['streaming'], voices: AURA },
  live: { configured: false }, read_aloud: { available: true, voices: AURA }, ...over,
});
const ALL = ['keyterms', 'two-pass', 'diarize', 'live-stt', 'server-voice', 'live-voice'] as const;

test('a full-featured provider shows every speech setting except live voice, which needs its own server', () => {
  assert.deepEqual(ALL.filter((f) => supports(eff(), f)), ['keyterms', 'two-pass', 'diarize', 'live-stt', 'server-voice']);
  assert.equal(supports(eff({ live: { configured: true } }), 'live-voice'), true);
});

test('each setting follows the capability it needs, not a provider name', () => {
  const stt = (capabilities: string[]) => eff({ stt: { provider: 'anything', label: 'Anything', capabilities } });
  assert.equal(supports(stt(['live', 'interim', 'batch']), 'keyterms'), false);
  assert.equal(supports(stt(['live', 'interim', 'batch']), 'diarize'), false);
  assert.equal(supports(stt(['live', 'interim', 'batch']), 'two-pass'), true);
  assert.equal(supports(stt(['live']), 'two-pass'), false, 'no batch pass to re-transcribe with');
  assert.equal(supports(stt(['batch', 'diarize']), 'live-stt'), false);
  assert.equal(supports(stt(['batch', 'diarize']), 'diarize'), true);
  // Text to speech with no fixed voice list and no read-aloud route: no picker.
  const el = eff({ tts: { provider: 'x', label: 'X', capabilities: ['streaming'], voices: null }, read_aloud: { available: false, voices: AURA } });
  assert.equal(supports(el, 'server-voice'), false);
});

test('unknown hides nothing; nothing configured is its own state', () => {
  for (const f of ALL) assert.equal(supports(null, f), true);
  assert.equal(nothingConfigured(null), false);
  assert.equal(nothingConfigured(eff()), false);
  const none = eff({ stt: null, tts: null, read_aloud: { available: false, voices: AURA } });
  assert.equal(nothingConfigured(none), true);
  assert.deepEqual(ALL.filter((f) => supports(none, f)), []);
  assert.equal(nothingConfigured({ ...none, live: { configured: true } }), false);
});

test('the voice picker lists the current provider and stores one choice per provider', () => {
  const s = { voice: 'aura-2-luna-en', ttsVoices: {} as Record<string, string> };
  assert.equal(voiceProvider(eff())?.id, 'deepgram_aura');
  assert.equal(storedVoice(eff(), s), 'aura-2-luna-en');
  assert.deepEqual(voicePatch(eff(), s, 'aura-2-thalia-en'), { voice: 'aura-2-thalia-en' });

  const openai = eff({ tts: { provider: 'openai', label: 'OpenAI', capabilities: ['streaming'], voices: OPENAI } });
  assert.deepEqual(voiceProvider(openai)?.voices, OPENAI);
  assert.equal(storedVoice(openai, s), '', 'the Aura choice is not offered to another provider');
  const patch = voicePatch(openai, s, 'cedar');
  assert.deepEqual(patch, { ttsVoices: { openai: 'cedar' } }, 'and choosing one does not touch the Aura choice');
  const after = { ...s, ...patch };
  assert.equal(storedVoice(openai, after), 'cedar');
  assert.equal(storedVoice(eff(), after), 'aura-2-luna-en', 'switching back brings the Aura voice back');
  assert.equal(storedVoice(openai, { ...after, ttsVoices: { openai: 'gone' } }), '', 'a voice the provider no longer lists falls back to its default');
  // No call provider, but the read-aloud route exists: its voices, the legacy key.
  const readOnly = eff({ tts: null });
  assert.equal(voiceProvider(readOnly)?.label, 'Deepgram Aura');
  assert.deepEqual(voicePatch(readOnly, s, 'aura-2-thalia-en'), { voice: 'aura-2-thalia-en' });
});

test('a call is asked only for a voice its provider has', () => {
  const s = { voice: 'aura-2-luna-en', ttsVoices: { openai: 'cedar' } };
  assert.equal(voiceForCall(eff(), s), 'aura-2-luna-en');
  assert.equal(voiceForCall(eff(), s, 'aura-2-thalia-en'), 'aura-2-thalia-en', 'a per-chat voice applies in its own provider');
  const openai = eff({ tts: { provider: 'openai', label: 'OpenAI', capabilities: ['streaming'], voices: OPENAI } });
  assert.equal(voiceForCall(openai, s), 'cedar');
  assert.equal(voiceForCall(openai, s, 'aura-2-thalia-en'), 'cedar', 'a per-chat Aura voice is not sent to another provider');
  assert.equal(voiceForCall(openai, { voice: 'aura-2-luna-en' }), '', 'no choice yet: the provider default, never the Aura id');
  const el = eff({ tts: { provider: 'elevenlabs', label: 'ElevenLabs', capabilities: ['streaming'], voices: null } });
  assert.equal(voiceForCall(el, s), '');
  assert.equal(voiceForCall(eff({ tts: null }), s), '');
  assert.equal(voiceForCall(null, s, 'aura-2-thalia-en'), 'aura-2-thalia-en', 'unknown: as before; the server drops a foreign voice');
});
