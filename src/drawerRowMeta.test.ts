import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortAge, shortCount, workSummary } from './drawerRowMeta.ts';

const NOW = new Date(2026, 11, 16, 15, 0).getTime();
const at = (d: Date) => d.getTime() / 1000;

test('shortAge: the iPhone cuts — now, minutes, hours today, weekday, date', () => {
  assert.equal(shortAge(NOW / 1000 - 20, NOW), 'now');
  assert.equal(shortAge(NOW / 1000 - 6 * 60, NOW), '6m');
  assert.equal(shortAge(at(new Date(2026, 11, 16, 13, 0)), NOW), '2h');
  // Yesterday evening is under 24 h ago but not the same day: weekday.
  assert.equal(shortAge(at(new Date(2026, 11, 15, 22, 0)), NOW), 'Tue');
  assert.equal(shortAge(at(new Date(2026, 11, 8, 9, 0)), NOW), '8 Dec');
  assert.equal(shortAge(0, NOW), '');
});

test('shortCount: thousands as one decimal k', () => {
  assert.equal(shortCount(230), '230');
  assert.equal(shortCount(3900), '3.9k');
  assert.equal(shortCount(1000), '1.0k');
});

test('workSummary: turns and tool calls, zero parts dropped, message count as fallback', () => {
  assert.equal(workSummary({ turnCount: 230, toolCount: 3900 }), '230 turns · 3.9k tool calls');
  assert.equal(workSummary({ turnCount: 1, toolCount: 0 }), '1 turn');
  assert.equal(workSummary({ turnCount: 0, toolCount: 0 }), '');
  assert.equal(workSummary({ turnCount: 2, toolCount: 1 }), '2 turns · 1 tool call');
  assert.equal(workSummary({ messageCount: 10 }), '10 messages');
  assert.equal(workSummary({ messageCount: 0 }), '0 messages');
});
