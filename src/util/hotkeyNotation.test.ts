import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { formatHotkey, isApplePlatform, withHotkey } from './hotkeyNotation.ts';

test('Apple hosts read the glyph notation, in the binding\'s modifier order', () => {
  assert.equal(formatHotkey('Cmd+Shift+C', true), '⌘⇧C');
  assert.equal(formatHotkey('cmd+k', true), '⌘K');
  assert.equal(formatHotkey('Cmd+/', true), '⌘/');
  assert.equal(formatHotkey('Cmd+Enter', true), '⌘⏎');
  assert.equal(formatHotkey('Ctrl+Alt+X', true), '⌃⌥X');
});

test('everywhere else reads Ctrl — never Win — joined with +', () => {
  assert.equal(formatHotkey('Cmd+Shift+C', false), 'Ctrl+Shift+C');
  assert.equal(formatHotkey('Meta+K', false), 'Ctrl+K');
  assert.equal(formatHotkey('Cmd+/', false), 'Ctrl+/');
  assert.equal(formatHotkey('Cmd+Enter', false), 'Ctrl+Enter');
  assert.equal(formatHotkey('Cmd+Ctrl+K', false), 'Ctrl+K', 'Cmd and Ctrl collapse to one Ctrl');
  for (const combo of ['Cmd+Shift+S', 'Super+K', 'cmd+shift+enter']) {
    assert.ok(!/Win/.test(formatHotkey(combo, false)), combo);
  }
});

test('bare keys, named keys, empty input', () => {
  assert.equal(formatHotkey('', true), '');
  assert.equal(formatHotkey('p', false), 'P');
  assert.equal(formatHotkey('Esc', false), 'Esc');
  assert.equal(formatHotkey('ArrowUp', true), '↑');
});

test('platform detection and label helper', () => {
  assert.equal(isApplePlatform('MacIntel'), true);
  assert.equal(isApplePlatform('iPhone'), true);
  assert.equal(isApplePlatform('Linux x86_64'), false);
  assert.equal(isApplePlatform('Win32'), false);
  assert.equal(withHotkey('New chat', 'Cmd+Shift+O', false), 'New chat · Ctrl+Shift+O');
  assert.equal(withHotkey('New chat', '', false), 'New chat');
});
