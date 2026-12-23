import { it } from 'node:test';
import assert from 'node:assert/strict';
import { joinMeeting } from './meetingAgent.ts';

it('missing meeting input is reported as a microphone failure', async () => {
  for (const shareMic of [true, false]) {
    const reason = await new Promise<string>(unavailable => {
      joinMeeting(new AbortController().signal, 'meeting', {
        shareMic, chat: 'chat', startedAt: Date.now(), name: 'agent', muted: false,
        onMuteToggle() {}, onMuted() {}, indicate() {}, onChannel() {}, status() {}, unavailable,
      });
    });
    assert.equal(reason, 'microphone unavailable');
  }
});
