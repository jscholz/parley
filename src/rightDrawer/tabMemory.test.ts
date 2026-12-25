// Strip-only TS.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { goToAction, nextTabIndex, restoreRememberedTab, tabToOpenOn } from './tabMemory.ts';

const TABS = ['doc', 'pins', 'activity'] as const;

test('toggle reopens on the remembered tab', () => {
  assert.equal(tabToOpenOn({ remembered: 'pins', attentionTab: 'activity', attentionPending: false, tabs: TABS }), 'pins');
  assert.equal(tabToOpenOn({ remembered: 'doc', attentionTab: 'activity', attentionPending: false, tabs: TABS }), 'doc');
});

test('toggle opens on the attention tab while something needs the user', () => {
  assert.equal(tabToOpenOn({ remembered: 'doc', attentionTab: 'activity', attentionPending: true, tabs: TABS }), 'activity');
  assert.equal(tabToOpenOn({ remembered: 'activity', attentionTab: 'activity', attentionPending: true, tabs: TABS }), 'activity');
});

test('an attention tab that does not exist is ignored', () => {
  assert.equal(tabToOpenOn({ remembered: 'pins', attentionTab: 'nope', attentionPending: true, tabs: TABS }), 'pins');
  assert.equal(tabToOpenOn({ remembered: 'pins', attentionTab: null, attentionPending: true, tabs: TABS }), 'pins');
});

test('an unknown remembered tab falls back to the first tab', () => {
  assert.equal(tabToOpenOn({ remembered: 'gone', attentionTab: 'activity', attentionPending: false, tabs: TABS }), 'doc');
});

test('restoreRememberedTab validates the stored id', () => {
  assert.equal(restoreRememberedTab('activity', TABS, 'pins'), 'activity');
  assert.equal(restoreRememberedTab('rail', TABS, 'pins'), 'pins');
  assert.equal(restoreRememberedTab(null, TABS, 'pins'), 'pins');
  assert.equal(restoreRememberedTab(undefined, TABS, 'missing'), 'doc');
});

test('go-to never closes: same tab on screen at its root is a no-op', () => {
  assert.equal(goToAction({ open: true, activeTab: 'pins', target: 'pins' }), 'none');
  assert.equal(goToAction({ open: true, activeTab: 'doc', target: 'doc', atRoot: true }), 'none');
  assert.equal(goToAction({ open: true, activeTab: 'doc', target: 'pins' }), 'select');
  assert.equal(goToAction({ open: false, activeTab: 'pins', target: 'pins' }), 'select');
});

test('go-to on the showing tab in a sub-view returns to its root', () => {
  assert.equal(goToAction({ open: true, activeTab: 'doc', target: 'doc', atRoot: false }), 'root');
  // Closed: a plain select (opens on the tab as it was left).
  assert.equal(goToAction({ open: false, activeTab: 'doc', target: 'doc', atRoot: false }), 'select');
  // Another tab: select, whatever the target's own view is.
  assert.equal(goToAction({ open: true, activeTab: 'pins', target: 'doc', atRoot: false }), 'select');
});

test('arrow keys rove across tabs and wrap', () => {
  assert.equal(nextTabIndex(0, 'ArrowRight', 3), 1);
  assert.equal(nextTabIndex(2, 'ArrowRight', 3), 0);
  assert.equal(nextTabIndex(0, 'ArrowLeft', 3), 2);
  assert.equal(nextTabIndex(1, 'Home', 3), 0);
  assert.equal(nextTabIndex(0, 'End', 3), 2);
  assert.equal(nextTabIndex(0, 'ArrowDown', 3), null);
  assert.equal(nextTabIndex(0, 'ArrowRight', 0), null);
});
