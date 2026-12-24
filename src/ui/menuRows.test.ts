import test from 'node:test';
import assert from 'node:assert/strict';
import { agentChoice, agentSettings, optionKey } from './menuRows.ts';

test('meeting choice preserves the last speak mode while excluded', () => {
  for (const speak of ['addressed', 'free']) {
    assert.equal(agentChoice(false, speak), 'none');
    assert.equal(agentChoice(true, speak), speak);
    assert.deepEqual(agentSettings('none', speak), { include: false, speak });
    for (const choice of ['addressed', 'free']) {
      assert.deepEqual(agentSettings(choice, speak), { include: true, speak: choice });
    }
  }
});
test('option navigation wraps, selects and returns', () => {
  assert.equal(optionKey('ArrowUp', 0, 3), 2);
  assert.equal(optionKey('ArrowDown', 2, 3), 0);
  assert.equal(optionKey('ArrowDown', 0, 3), 1);
  for (const key of ['Enter', ' ']) assert.equal(optionKey(key, 0, 2), 'pick');
  assert.equal(optionKey('Escape', 0, 2), 'close');
  assert.equal(optionKey('Tab', 0, 2), undefined);
});

test('trigger opens on activation, closes one level and lets Tab through', () => {
  for (const key of ['Enter', ' ', 'ArrowRight', 'ArrowDown', 'ArrowUp']) {
    assert.equal(optionKey(key, -1, 3), 'open');
  }
  for (const key of ['ArrowLeft', 'Escape']) {
    assert.equal(optionKey(key, -1, 3), 'close');
    assert.equal(optionKey(key, 1, 3), 'close');
  }
  assert.equal(optionKey('Tab', -1, 3), undefined);
});
