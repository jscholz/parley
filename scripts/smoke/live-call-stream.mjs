// Observe the live SSE path before any history response can repair the DOM.
import { waitForReady, pollUntil, assert, openSidebar, clickRow } from './lib.mjs';

export const NAME = 'live-call-stream';
export const DESCRIPTION = 'Spoken lines and a collapsed live hand-over survive the history refresh in place';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:live-stream';
const t = Date.now() / 1000 - 60;
const seed = { role: 'assistant', parley_id: 'msg_seed', content: 'Stream ready', timestamp: t };
const spoken = (id, role, content, dt) => ({
  parley_id: id, item_id: 'item_' + id, role, content, created_at: t + dt, kind: 'live', origin: 'live',
});
const user = spoken('live_user', 'user', 'What is on tomorrow?', 1);
const voice = spoken('live_voice', 'assistant', 'Let me check.', 2);
const next = spoken('live_next', 'user', 'And Friday?', 4);
const prompt = '[Live call, the last things said (most recent last)]\nUser: What is on tomorrow?\nVoice: Let me check.\n\n[Request from the live call]\nCheck my calendar.';
const turn = { turn_id: 'turn_call', user_message_id: 'umsg_call' };
const reply = { message_id: 'msg_call', text: 'Two meetings.' };
const history = (mock, messages) => mock.addChat(CHAT, {
  title: 'Streaming call', lastActiveAt: Date.now(), messages: [seed, ...messages],
});

export function MOCK_SETUP(mock) { history(mock, []); }

export default async function run({ page, mock, log }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, () => document.querySelector('#transcript')?.textContent.includes('Stream ready'));
  await page.evaluate(() => {
    const root = document.querySelector('#transcript');
    const added = [];
    const bad = [];
    const first = new Map();
    const inspect = (node, record) => {
      const text = node.querySelector('.text')?.textContent.trim() ?? '';
      if (record) added.push([node.dataset.key, text]);
      if (node.matches('.line.s0') && (!text || text === 'You' || text.includes('[Live call'))) bad.push(text);
      const key = node.dataset.key;
      if (key?.startsWith('live_') || node.matches('.live-ask')) {
        if (!first.has(key)) first.set(key, node);
        if (first.get(key) !== node) bad.push('replaced ' + key);
      }
    };
    const selector = '.line, .live-ask';
    const observer = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        if (node.matches(selector)) inspect(node, true);
        node.querySelectorAll(selector).forEach(el => inspect(el, true));
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    window.callProbe = (keys, marker) => {
      root.querySelectorAll(selector).forEach(el => inspect(el, false));
      if (bad.length) return { bad, added };
      if (!root.textContent.includes(marker)) return null;
      for (const key of keys) {
        const matches = root.querySelectorAll('[data-key="' + key + '"]');
        if (matches.length !== 1 || matches[0] !== first.get(key)) return null;
      }
      const asks = root.querySelectorAll('.live-ask');
      if (asks.length !== 1 || !asks[0].querySelector('[aria-expanded="false"]') || asks[0].querySelector('.turn-ack')) return null;
      return { bad, added };
    };
  });
  const push = (type, data) => mock.pushEnvelope({ type, chat_id: CHAT, ...data });
  const keys = ['live_user', 'live_voice', 'ask:umsg_call'];
  const check = async marker => {
    const result = await pollUntil(page, ([ids, mark]) => window.callProbe(ids, mark), [keys, marker],
      { polling: 25, label: 'Missing call rows at ' + marker });
    assert(!result.bad.length, JSON.stringify(result));
    return result.added;
  };
  push('live_rows', { rows: [user, voice] });
  push('user_message', { message_id: turn.user_message_id, origin: 'live_ask', text: prompt });
  await check('Check my calendar.');
  assert(await page.evaluate(() => {
    const voice = document.querySelector('[data-key="live_voice"]');
    return voice?.matches('.agent.voice-bubble') && !!voice.querySelector('.voice-waveform')
      && voice.nextElementSibling?.matches('.live-ask');
  }), 'The collapsed hand-over should immediately follow the waveform bubble');
  push('turn_start', turn);
  // A placeholder must not claim the id of the real line that follows.
  push('live_rows', { rows: [{ ...next, content: '' }, { ...next, content: 'You' }] });
  push('live_rows', { rows: [next] });
  push('live_rows', { rows: [next] });
  keys.push(next.parley_id);
  await check(next.content);
  push('reply_delta', reply);
  await check(reply.text);
  push('reply_final', reply);
  push('turn_end', { ...turn, outcome: 'success', active_turns: 0 });

  const durable = row => ({ ...row, timestamp: row.created_at });
  history(mock, [
    durable(user), durable(voice),
    { role: 'user', parley_id: turn.user_message_id, origin: 'live_ask', content: prompt, timestamp: t + 3 },
    durable(next),
    { role: 'assistant', parley_id: reply.message_id, content: reply.text, timestamp: t + 5 },
    { role: 'assistant', parley_id: 'msg_history', content: 'History landed', timestamp: t + 6 },
  ]);
  mock.emitReplayGap('refresh call history');
  const added = await check('History landed');
  log(JSON.stringify(added));
  for (const key of keys) assert(added.filter(([id]) => id === key).length === 1, key + ' added more or less than once');
}
