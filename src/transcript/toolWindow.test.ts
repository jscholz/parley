import assert from 'node:assert/strict';
import { test } from 'node:test';
import { project } from './projection.ts';
import { reconcileTools } from './reconciler.ts';
import type { ChatState, ConversationItem } from './types.ts';

// Only the DOM operations needed to mount collapsed tool entries.
function element() {
  return {
    dataset: {}, style: {}, children: [],
    appendChild(child) { this.children.push(child); },
    addEventListener() {},
    querySelector() { return null; },
  } as unknown as HTMLElement;
}

test('project leaves durable tool JSON to the mounted window', t => {
  const durable: ConversationItem[] = [];
  for (let i = 0; i < 2000; i++) {
    const timestamp = 1747000000000 + i;
    const truncated = i % 2 === 0;
    durable.push(
      { id: 'u' + i, role: 'user', content: 'go ' + i, timestamp },
      { id: 'r' + i, role: 'tool', tool_call_id: 'c' + i, tool_name: 'terminal', timestamp,
        content: truncated ? '{"command":"cut' : '{"command":"done"}', truncated },
    );
  }
  const state: ChatState = {
    durable, inflight: [], pendingSends: [], decorations: [],
    pagination: { firstId: null, lastId: null, hasMore: false, hasMoreNewer: false },
  };
  const spy = t.mock.method(JSON, 'parse');
  let rows = project(state);
  const first = spy.mock.callCount();
  rows = project(state);
  const second = spy.mock.callCount() - first;
  for (let i = 2; i < 20; i++) rows = project(state);
  const projected = spy.mock.callCount();

  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: element } });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));
  const tools = rows.flatMap(row => row.kind === 'activityRow' ? row.tools : []);
  const full = element();
  reconcileTools(full, tools.slice(-150));
  const total = spy.mock.callCount();
  t.diagnostic(JSON.stringify({ first, second, projected, total }));
  assert.equal(tools.length, 2000);
  assert.equal(full.children.length, 150);
  assert.equal(second, 0);
  assert.equal(projected, 0);
  // Master (5a0c76e4) parsed only the 150 mounted results, including cut previews.
  assert.ok(total <= 150);
});
