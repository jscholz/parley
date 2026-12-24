/**
 * draftChatIds — the accessor that keeps an UNSTARTED conversation
 * reachable.
 *
 * He started typing in a brand-new chat, an approval banner pulled him
 * elsewhere, and the draft became unreachable: an unstarted conversation
 * has no server row, and the drawer only ever painted a placeholder for
 * the ACTIVE fresh chat. The text itself was safe in IDB — the ROW was
 * what disappeared. sessionDrawer now renders a row per unstarted chat
 * that holds a draft, driven by this accessor.
 *
 * Headless: appendDraft writes through the same store as typing without
 * needing a textarea (same approach as dictationBinding.test.ts).
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import * as drafts from './composerDrafts.ts';

const A = 'chat-unstarted-a';
const B = 'chat-unstarted-b';

describe('draftChatIds', () => {
  beforeEach(() => {
    drafts.clearDraft(A);
    drafts.clearDraft(B);
  });

  it('lists a chat holding a draft', () => {
    drafts.appendDraft(A, 'half-written question');
    assert.deepEqual(drafts.draftChatIds(), [A]);
  });

  it('lists every such chat, so two stranded drafts both keep a row', () => {
    drafts.appendDraft(A, 'first');
    drafts.appendDraft(B, 'second');
    assert.deepEqual(drafts.draftChatIds().sort(), [A, B].sort());
  });

  it('ignores a whitespace-only draft — that is not text worth a row', () => {
    drafts.appendDraft(A, '   \n  ');
    assert.deepEqual(drafts.draftChatIds(), []);
  });

  it('drops a chat once its draft is cleared (send, or the chat being deleted)', () => {
    drafts.appendDraft(A, 'text');
    assert.deepEqual(drafts.draftChatIds(), [A]);
    drafts.clearDraft(A);
    assert.deepEqual(drafts.draftChatIds(), []);
  });
});

function image(id: string): drafts.DraftAttachment {
  const file = new File([id], id + '.png', { type: 'image/png' });
  return { id, file, fileName: file.name, mimeType: file.type, size: file.size };
}

// Just the IDB requests used by composerDrafts. Reopen the same rows from
// a fresh module to exercise hydration independently of the live tray.
function memoryDatabase() {
  const tables = new Map<string, Map<string, any>>();
  function table(name: string) {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  }
  function request(result: unknown) {
    const req = { result, onsuccess: null as (() => void) | null };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  }
  const db = {
    close() {},
    transaction() {
      const tx = {
        oncomplete: null as (() => void) | null,
        objectStore(name: string) {
          const rows = table(name);
          return {
            getAll: () => request([...rows.values()].reverse()),
            put(row: any) {
              const key = name === 'attachments' ? [row.chatId, row.id] : row.chatId;
              rows.set(JSON.stringify(key), structuredClone(row));
            },
            delete(key: unknown) { rows.delete(JSON.stringify(key)); },
          };
        },
      };
      setImmediate(() => tx.oncomplete?.());
      return tx;
    },
  };
  return { open: () => request(db), files: table('attachments') };
}

describe('device-local draft attachments', () => {
  it('round trips ordered files, sweeps orphans, removes one and spends the other on acceptance', async t => {
    const db = memoryDatabase();
    Object.assign(globalThis, { indexedDB: db });
    t.after(() => { Reflect.deleteProperty(globalThis, 'indexedDB'); });
    const [first, second] = [image('z'), image('a')];
    await drafts.saveAttachments(A, [first, second]);
    db.files.set(JSON.stringify([B, 'lost']), { chatId: B, ...image('lost') });
    const fresh: typeof drafts = await import('./composerDrafts.ts?' + 'reload');
    await fresh.hydrateDrafts();
    assert.equal(db.files.size, 2);
    assert.deepEqual(fresh.draftChatIds(), [A]);
    assert.equal(fresh.draftSnippet(A), '2 attachments');
    assert.deepEqual(fresh.loadAttachments(B), []);
    const files = fresh.loadAttachments(A);
    assert.deepEqual(files.map(a => a.fileName), ['z.png', 'a.png']);
    assert.deepEqual(await Promise.all(files.map(a => a.file.text())), ['z', 'a']);
    await fresh.saveAttachments(A, files.slice(1));
    assert.equal(db.files.size, 1);
    const settle = fresh.beginAttachmentSend(A);
    fresh.clearText(A);
    assert.equal(db.files.size, 1);
    settle(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db.files.size, 0);
    assert.deepEqual(fresh.draftChatIds(), []);
    await fresh.saveAttachments(A, [first]);
    const finish = fresh.beginAttachmentSend(A);
    await fresh.saveAttachments(A, [second]);
    assert.equal(db.files.size, 2);
    finish(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...db.files.values()].map(row => row.id), [second.id]);
    await drafts.clearAttachments(A);
  });

  it('limits file size, count and total, evicting whole oldest trays first', () => {
    const sized = (size: number) => ({ ...image(String(size)), size, file: { size } as File });
    const files = [sized(25_000_001), ...Array.from({ length: 11 }, () => sized(1))];
    assert.deepEqual(drafts.boundedAttachments(files), files.slice(1, 11));
    assert.equal(drafts.boundedAttachments(Array(10).fill(sized(25_000_000))).length, 8);
    const row = (savedAt: number, bytes: number) => ({ chatId: String(savedAt), ids: ['a'], bytes, savedAt });
    const rows = [row(3, 200_000_000), row(1, 1), row(2, 20)];
    assert.deepEqual(drafts.oldestToEvict(rows), [rows[1], rows[2]]);
  });

  it('retains the editable tray when IndexedDB throws', async t => {
    Object.assign(globalThis, { indexedDB: { open() { throw new Error('private mode'); } } });
    t.after(() => { Reflect.deleteProperty(globalThis, 'indexedDB'); });
    const item = image('offline');
    await drafts.saveAttachments(A, [item]);
    assert.deepEqual(drafts.loadAttachments(A), [item]);
    assert.ok(drafts.draftChatIds().includes(A));
    drafts.clearDraft(A);
    assert.deepEqual(drafts.loadAttachments(A), []);
  });
});
