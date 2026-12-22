// A live (duplex) call in the transcript (docs/LIVE_VOICE.md, owner's first
// iPhone test 2026-12-21), seeded with the real rows of that call:
//   T1  spoken lines render as ordinary user / agent bubbles, no "· live call" labels
//   T2  a verification hand-over is ONE collapsed tool-style row; the supervisor
//       prompt, image paths and the CONFIRMED reply never show as text or bubbles
//   T3  the verified voice bubble carries a confirmed verdict; a corrected one a corrected verdict
//   T4  a delegation's reply stays a normal agent bubble

import { waitForReady, pollUntil, assert, openSidebar, clickRow } from './lib.mjs';

export const NAME = 'live-call-transcript';
export const DESCRIPTION = 'Live-call lines are normal bubbles; hand-overs are one tool-style row; verdicts mark the voice bubble';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:live-call-ux';
const DIGEST = '[Live call, the last things said (most recent last)]\nUser: How do you describe those tiles?\nVoice: They are light beige with subtle natural variations.\n\n[Request from the live call]\n';
const VERIFY = (q, a) => `${DIGEST}${q}\n\nThe voice model has already answered the person: "${a}"\nWrite two lines in the content field. On the first line, independently answer the question in a few words. On the last line, write exactly CONFIRMED if the voice answer agrees in meaning. Reasonable rounding and loose wording are fine. If anything is wrong, even an extra detail, write only a short spoken correction on the last line, starting with "Actually," or "Not quite,".\n\n[Image attached at: /home/x/.hermes/cache/documents/native-inputs/abc/parley-attach-1.jpg]\n[Image attached at: /home/x/.hermes/cache/documents/native-inputs/def/parley-attach-2.jpg]\n[screenshot]\n[screenshot]`;

export function MOCK_SETUP(mock) {
  const t = Date.now() / 1000 - 600;
  const live = (role, content, id, dt) => ({ role, content, parley_id: id, timestamp: t + dt, origin: 'live', kind: 'live' });
  mock.addChat(CHAT, {
    title: 'Live call UX', lastActiveAt: Date.now() - 1000,
    messages: [
      live('user', 'How do you describe those tiles?', 'live_u1', 1),
      live('assistant', 'They are light beige with subtle natural variations.', 'live_a1', 2),
      { role: 'user', origin: 'live_ask', content: VERIFY('Describe the tiles visible in the camera pictures.', 'They are light beige with subtle natural variations.'), parley_id: 'umsg_v1', timestamp: t + 3 },
      ...[1, 2].flatMap(i => [
        { role: 'assistant', content: '', timestamp: t + 3 + i / 10 },
        { role: 'tool', tool_name: 'vision_analyze', tool_call_id: 'vision-' + i, content: 'frame ' + i, timestamp: t + 3.05 + i / 10 },
      ]),
      { role: 'assistant', content: 'Light beige, stone-look tiles.\nCONFIRMED', parley_id: 'msg_v1', timestamp: t + 4 },
      live('user', 'And the scale?', 'live_u2', 5),
      live('assistant', 'The scale is blue.', 'live_a2', 6),
      { role: 'user', origin: 'live_ask', content: VERIFY('What colour is the scale?', 'The scale is blue.'), parley_id: 'umsg_v2', timestamp: t + 7 },
      { role: 'assistant', content: 'White.\nActually, the scale is white.', parley_id: 'msg_v2', timestamp: t + 8 },
      { role: 'user', origin: 'live_ask', content: `${DIGEST}What is on my calendar tomorrow?`, parley_id: 'umsg_d1', timestamp: t + 9 },
      { role: 'assistant', content: 'DELEGATION-ANSWER-MARK: two meetings tomorrow.', parley_id: 'msg_d1', timestamp: t + 10 },
    ],
  });
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  const s = await pollUntil(page, () => {
    const tr = document.getElementById('transcript');
    if (!tr || !/DELEGATION-ANSWER-MARK/.test(tr.textContent || '')) return null;
    const text = tr.textContent || '';
    const bubbleOf = (needle) => Array.from(tr.querySelectorAll('.line')).find((l) => (l.textContent || '').includes(needle));
    const cls = (el) => (el ? el.className : '');
    return {
      label: /· live call/.test(text),
      prompt: /Write two lines|Image attached at|\[screenshot\]/.test(Array.from(tr.querySelectorAll('.line')).filter((l) => !l.closest('details[open]')).map((l) => l.innerText).join('\n')),
      confirmedBubble: /CONFIRMED/.test(Array.from(tr.querySelectorAll('.line:not(.live-ask)')).map((l) => l.innerText).join('\n')),
      handovers: tr.querySelectorAll('.live-ask').length,
      user1: cls(bubbleOf('How do you describe those tiles?')),
      wave: !!bubbleOf('They are light beige')?.querySelector('.bubble .voice-waveform[aria-label="Agent"]'),
      plain: !!tr.querySelector('.line.agent:not(.voice-bubble)[data-key="msg_d1"]'),
      voice1: cls(bubbleOf('They are light beige')),
      v1: bubbleOf('They are light beige')?.querySelector('.live-verdict')?.getAttribute('data-verdict') || null,
      v2: bubbleOf('The scale is blue.')?.querySelector('.live-verdict')?.getAttribute('data-verdict') || null,
      delegationBubble: !!bubbleOf('DELEGATION-ANSWER-MARK') && !bubbleOf('DELEGATION-ANSWER-MARK').closest('.live-ask'),
    };
  }, null, { timeout: 10000, label: 'live call chat did not render' });
  log(JSON.stringify(s));
  assert(!s.label, 'T1: "· live call" labels still shown');
  assert(/s0|user/.test(s.user1) && !/live-ask/.test(s.user1), `T1: user line not a user bubble (${s.user1})`);
  assert(s.wave && /voice-bubble/.test(s.voice1) && s.plain, 'T1: voice alone has a tinted waveform bubble');
  assert(/agent|assistant|s1/.test(s.voice1), `T1: voice line not an agent bubble (${s.voice1})`);
  assert(s.handovers === 3, `T2: expected 3 hand-over rows, got ${s.handovers}`);
  assert(!s.prompt, 'T2: supervisor prompt / image paths visible while collapsed');
  assert(!s.confirmedBubble, 'T2: CONFIRMED reply shown as a bubble');
  assert(s.v1 === 'confirmed', `T3: first voice line verdict ${s.v1}`);
  assert(s.v2 === 'corrected', `T3: second voice line verdict ${s.v2}`);
  assert(s.delegationBubble, 'T4: delegation answer is not a normal bubble');
  const check = page.locator('#transcript .live-ask').first();
  await check.locator('.activity-row-summary').click();
  assert(await check.locator('.tool-row:visible').count() === 2, 'both vision steps appear inside the check');
  assert(await check.locator('.live-ask-content').innerText().then(t => t.includes('Light beige')), 'answer below tools');
  await page.screenshot({ path: process.env.SMOKE_SHOT || '/tmp/live-call-transcript.png' });
}
