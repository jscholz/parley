import { pollUntil, waitForReady, openSidebar, clickRow, waitForDrawerQuiet, SEL } from './lib.mjs';

export const NAME = 'composer-draft-attachments';
export const DESCRIPTION = 'Ordered image drafts survive reload and chat switches until removal or send';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const A = 'mock-image-draft-a';
const B = 'mock-image-draft-b';
const text = 'look at these';
const names = ['first.png', 'second.png'];

export function MOCK_SETUP(mock) {
  for (const id of [A, B]) mock.addChat(id, {
    title: id,
    messages: [{ role: 'user', content: 'seed-' + id, parley_id: 'umsg_' + id, timestamp: Date.now() / 1000 - 300 }],
    lastActiveAt: Date.now() - 1000,
  });
}

export default async function run({ page }) {
  const view = async id => {
    await openSidebar(page);
    await clickRow(page, id);
    await page.waitForFunction(id => document.querySelector('#transcript')?.textContent.includes('seed-' + id), id);
    await waitForDrawerQuiet(page);
  };
  const check = (value, files) => page.waitForFunction(({ value, files }) => {
    const imgs = [...document.querySelectorAll('#composer-attachments .attachment-chip img')];
    return document.querySelector('#composer-input')?.value === value &&
      imgs.length === files.length && imgs.every((img, i) => img.alt === files[i] && img.naturalWidth);
  }, { value, files });
  const reload = async (value, files) => {
    await pollUntil(page, ({ id, value, count }) => new Promise(resolve => {
      const req = indexedDB.open('parley-drafts');
      req.onerror = () => resolve(false);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction(['drafts', 'attachments']);
        const draft = tx.objectStore('drafts').get(id);
        const blobs = tx.objectStore('attachments').count(IDBKeyRange.bound([id], [id, []]));
        tx.onabort = () => resolve(false);
        tx.oncomplete = () => resolve((draft.result?.text ?? '') === value && blobs.result === count);
        db.close();
      };
    }), { id: A, value, count: files.length }, { label: 'stored text and file count before reload' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /Connected/.test(document.body.innerText));
    await view(A);
    await check(value, files);
  };

  await waitForReady(page);
  await view(A);
  const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await page.setInputFiles('#attach-input', names.map(name => ({ name, mimeType: 'image/png', buffer })));
  await check('', names);
  await view(B);
  await check('', []);
  await page.locator(`[data-chat-id="${A}"] .sess-draft-badge`).first().waitFor({ state: 'attached' });
  await view(A);
  await check('', names);
  await page.fill(SEL.composer, text);
  await reload(text, names);
  await view(B);
  await check('', []);
  await view(A);
  await check(text, names);
  await page.locator('#composer-attachments .chip-remove').first().click();
  await reload(text, names.slice(1));
  const cleared = page.waitForResponse(r => r.url().endsWith('/drafts/' + A) && r.request().method() === 'PUT' && r.request().postDataJSON().text === '', { timeout: 8000 });
  await page.click(SEL.send);
  await cleared;
  await reload('', []);
}
