// A live (duplex) call in the transcript (docs/LIVE_VOICE.md, owner's first
// iPhone test 2026-12-21), seeded with the real rows of that call:
//   T1  spoken lines render as ordinary user / agent bubbles, no "· live call" labels
//   T2  a verification hand-over is ONE collapsed tool-style row; the supervisor
//       prompt, image paths and the CONFIRMED reply never show as text or bubbles
//   T3  the verified voice bubble carries a confirmed verdict; a corrected one a corrected verdict
//   T4  a delegation's reply stays a normal agent bubble
//   T5  expanding a hand-over shows what the agent was given, in order:
//       Request (exactly as sent), Context from the call, Camera (frames), Outcome
//   T6  a hand-over read aloud only in part: the collapsed mark says reading
//       stopped; expanded, Outcome carries the reason, the changed request and
//       what it replaces, and a Spoken section shows what was read aloud

import { waitForReady, pollUntil, assert, openSidebar, clickRow } from './lib.mjs';

export const NAME = 'live-call-transcript';
export const DESCRIPTION = 'Live-call lines are normal bubbles; hand-overs are one tool-style row; verdicts mark the voice bubble';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:live-call-ux';
const DIGEST = '[Live call, the last things said (most recent last)]\nUser: How do you describe those tiles?\nVoice: They are light beige with subtle natural variations.\n\n[Request from the live call]\n';
const VERIFY = (q, a) => `${DIGEST}${q}\n\nThe voice model has already answered the person: "${a}"\nWrite two lines in the content field. On the first line, independently answer the question in a few words. On the last line, write exactly CONFIRMED if the voice answer agrees in meaning. Reasonable rounding and loose wording are fine. If anything is wrong, even an extra detail, write only a short spoken correction on the last line, starting with "Actually," or "Not quite,".\n\n[Image attached at: /home/x/.hermes/cache/documents/native-inputs/abc/parley-attach-1.jpg]\n[Image attached at: /home/x/.hermes/cache/documents/native-inputs/def/parley-attach-2.jpg]\n[screenshot]\n[screenshot]`;

const SENT = '[Atlas refers to you, the agent.]\nRead the dentist letter on camera';
const SECTIONS_META = {
  version: 1, live_call: 'peer-1', generation: 1, kind: 'delegate', call_id: 'call_s1', user_message_id: 'umsg_s1',
  request: 'Read the dentist letter on camera', sent_request: SENT,
  context: ['User: What does the dentist letter say?', 'Voice: Let me look.'], pictures: 3,
  answer: 'SECTIONS-ANSWER: Tuesday at nine.', spoken: 'cut', answered_ms: 6400,
};

const READ_META = {
  version: 1, live_call: 'peer-1', generation: 1, kind: 'delegate', call_id: 'call_r1', user_message_id: 'umsg_r1',
  request: 'Read the school email', context: ['User: Read me the school email.'],
  answer: 'READ-ANSWER: Trip on Friday. Bring a packed lunch. Pick-up at four.', spoken: 'cut', answered_ms: 2100,
  truncated: true, read_stopped: 'interrupted', spoken_part: 'Trip on Friday. Bring a packed lunch.',
  steered: ['Read the school email', 'Read the school email from today'], restart_of: 'umsg_r0',
};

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
      live('user', 'What does the dentist letter say?', 'live_u3', 11),
      live('assistant', 'Let me look.', 'live_a3', 12),
      { role: 'user', origin: 'live_ask', content: `${DIGEST}${SENT}`, parley_id: 'umsg_s1', timestamp: t + 13, live_ask: SECTIONS_META,
        attachments: [1, 2, 3].map(i => ({ url: `/api/parley/uploads/umsg_s1/${i}`, mimeType: 'image/jpeg', fileName: `frame-${i}.jpg`, size: 900 })) },
      { role: 'assistant', content: 'SECTIONS-ANSWER: Tuesday at nine.', parley_id: 'msg_s1', timestamp: t + 14, live_ask: SECTIONS_META },
      { role: 'user', origin: 'live_ask', content: `${DIGEST}Read the school email`, parley_id: 'umsg_r1', timestamp: t + 15, live_ask: READ_META },
      { role: 'assistant', content: READ_META.answer, parley_id: 'msg_r1', timestamp: t + 16, live_ask: READ_META },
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
  assert(s.handovers === 5, `T2: expected 5 hand-over rows, got ${s.handovers}`);
  assert(!s.prompt, 'T2: supervisor prompt / image paths visible while collapsed');
  assert(!s.confirmedBubble, 'T2: CONFIRMED reply shown as a bubble');
  assert(s.v1 === 'confirmed', `T3: first voice line verdict ${s.v1}`);
  assert(s.v2 === 'corrected', `T3: second voice line verdict ${s.v2}`);
  assert(s.delegationBubble, 'T4: delegation answer is not a normal bubble');
  const check = page.locator('#transcript .live-ask').first();
  await check.locator('.activity-row-summary').click();
  assert(await check.locator('.tool-row:visible').count() === 2, 'both vision steps appear inside the check');
  assert(await check.locator('.live-ask-content').innerText().then(t => t.includes('Light beige')), 'answer below tools');
  // T5: the delegation with the new metadata, collapsed until asked.
  const row = page.locator('#transcript .live-ask').filter({ hasText: 'Read the dentist letter' });
  assert(!(await row.locator('.live-ask-section').first().isVisible()), 'T5: sections visible while collapsed');
  await row.locator('.activity-row-summary').click();
  const sections = await pollUntil(page, () => {
    const el = Array.from(document.querySelectorAll('#transcript .live-ask')).find(r => /Read the dentist letter/.test(r.textContent || ''));
    const shown = el && Array.from(el.querySelectorAll('.live-ask-section')).filter(x => x.getClientRects().length);
    if (!shown || shown.length !== 4) return null;
    return shown.map(x => ({ label: x.querySelector('.live-ask-label').innerText.trim(), value: x.querySelector('.live-ask-value').innerText.trim(),
      images: x.querySelectorAll('.line-attachments img').length }));
  }, null, { timeout: 5000, label: 'T5: expanded hand-over did not show four sections' });
  log(JSON.stringify(sections));
  assert(sections.map(x => x.label.toLowerCase()).join('|') === 'request|context from the call|camera|outcome', `T5: section order ${sections.map(x => x.label)}`);
  assert(sections[0].value === SENT, `T5: request ${JSON.stringify(sections[0].value)}`);
  assert(sections[1].value.includes('User: What does the dentist letter say?') && sections[1].value.includes('Voice: Let me look.'), `T5: context ${sections[1].value}`);
  assert(sections[2].value.startsWith('3 frames') && sections[2].images === 3, `T5: camera ${JSON.stringify(sections[2])}`);
  assert(sections[3].value === 'Answered in 6.4 s · cut off', `T5: outcome ${sections[3].value}`);
  // T6: read aloud only in part.
  const readRow = page.locator('#transcript .live-ask').filter({ hasText: 'Read the school email' });
  const collapsed = await pollUntil(page, () => {
    const el = Array.from(document.querySelectorAll('#transcript .live-ask')).find(r => /Read the school email/.test(r.textContent || ''));
    return el?.querySelector('.ar-summary-label')?.textContent?.trim() || null;
  }, null, { timeout: 5000, label: 'T6: read-aloud row did not render' });
  assert(collapsed === 'Asked the agent: Read the school email · reading stopped', `T6: collapsed ${JSON.stringify(collapsed)}`);
  await readRow.locator('.activity-row-summary').click();
  const read = await pollUntil(page, () => {
    const el = Array.from(document.querySelectorAll('#transcript .live-ask')).find(r => /Read the school email/.test(r.textContent || ''));
    const shown = el && Array.from(el.querySelectorAll('.live-ask-section')).filter(x => x.getClientRects().length);
    if (!shown || shown.length !== 5) return null;
    return shown.map(x => ({ label: x.querySelector('.live-ask-label').innerText.trim(), value: x.querySelector('.live-ask-value').innerText.trim() }));
  }, null, { timeout: 5000, label: 'T6: expanded read-aloud row did not show five sections' });
  log(JSON.stringify(read));
  assert(read.map(x => x.label.toLowerCase()).join('|') === 'request|context from the call|camera|outcome|spoken', `T6: section order ${read.map(x => x.label)}`);
  assert(read[3].value === 'Answered in 2.1 s · reading stopped\nReading stopped: you spoke over it\nChanged to: Read the school email from today\nReplaces a cancelled request',
    `T6: outcome ${JSON.stringify(read[3].value)}`);
  assert(read[4].value === 'Trip on Friday. Bring a packed lunch.', `T6: spoken ${JSON.stringify(read[4].value)}`);
  await page.screenshot({ path: process.env.SMOKE_SHOT || '/tmp/live-call-transcript.png' });
}
