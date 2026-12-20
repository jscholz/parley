// Two-pass dictation (2026-12-20): the words the second pass changed flash in the composer
// (soft accent, fades ~1.5 s) so a correction reads as a correction; identical text flashes nothing;
// and the composer's text block does not move when the dictation row goes away.
// Mocked at the data-channel level like dictate-text-metrics.

import { waitForReady, resetServerSettings, assert, pollUntil } from './lib.mjs';

export const NAME = 'dictate-corrections';
export const DESCRIPTION = 'Two-pass finalisation highlights exactly the changed words, briefly; the composer text block does not move when dictation ends';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';


export default async function run({ page, log }) {
  await page.addInitScript(() => {
    window.__TEST_FAKE_PCS__ = [];
    window.__DC_SENT__ = [];
    // How the fake bridge answers dictation-finish: { text, delayMs } or null (never).
    window.__DF_REPLY__ = null;
    class FakePC extends EventTarget {
      constructor() {
        super();
        this.localDescription = null;
        this.connectionState = 'new';
        this.iceConnectionState = 'new';
        this.dc = null;
        window.__TEST_FAKE_PCS__.push(this);
      }
      addTrack() {}
      addTransceiver() { return { direction: 'sendrecv', sender: { replaceTrack: async () => {} } }; }
      createDataChannel(label) {
        const dc = new EventTarget();
        dc.readyState = 'open';
        dc.label = label;
        dc.send = (data) => {
          let msg = null;
          try { msg = JSON.parse(data); } catch { /* not JSON */ }
          window.__DC_SENT__.push(msg);
          if (msg?.type === 'dictation-finish' && window.__DF_REPLY__) {
            const { text, delayMs = 300 } = window.__DF_REPLY__;
            setTimeout(() => dc.dispatchEvent(new MessageEvent('message', {
              data: JSON.stringify({ type: 'dictation-final', id: msg.id, text }),
            })), delayMs);
          }
        };
        dc.close = () => { dc.readyState = 'closed'; };
        queueMicrotask(() => { try { dc.dispatchEvent(new Event('open')); } catch {} });
        this.dc = dc;
        return dc;
      }
      async createOffer() { return { sdp: 'v=0\r\n(fake offer)\r\n', type: 'offer' }; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription() {}
      async addIceCandidate() {}
      async getStats() { return new Map(); }
      close() { this.connectionState = 'closed'; }
      _setConnectionState(s) {
        this.connectionState = s;
        this.dispatchEvent(new Event('connectionstatechange'));
      }
    }
    window.RTCPeerConnection = FakePC;
    /** The bridge speaking on the newest peer's data channel. */
    window.__bridge = (env) => {
      const pcs = window.__TEST_FAKE_PCS__;
      pcs[pcs.length - 1]?.dc?.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(env) }));
    };
  });

  let offers = 0;
  await page.route('**/api/rtc/offer', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    offers++;
    // The first dictation answers slowly, so its row is seen saying Connecting….
    if (offers === 1) await new Promise((r) => setTimeout(r, 800));
    await route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ peer_id: `fake-peer-${offers}`, sdp: 'v=0\r\n(fake answer)\r\n', type: 'answer' }) });
  });
  await page.route('**/api/rtc/ice', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await page.route('**/api/rtc/close', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }));
  await waitForReady(page);
  await resetServerSettings(page, { streamingEngine: 'server', tts: false, dictateRealtime: true });
  await page.evaluate(async () => {
    const settings = await import('/build/settings.mjs');
    settings.set('dictateRealtime', true);
    settings.set('dictationTwoPass', true);
  });

  const user = (text, isFinal) => page.evaluate(({ t, f }) =>
    window.__bridge({ type: 'transcript', role: 'user', text: t, is_final: f }), { t: text, f: isFinal });
  const click = (sel) => page.evaluate((s) => document.querySelector(s)?.click(), sel);

  /** Top of the text block as the eye sees it: the view's first glyph box while it draws, else the textarea's content box. */
  const textTop = () => page.evaluate(() => {
    const field = document.querySelector('.composer-field');
    const ta = document.getElementById('composer-input');
    const view = field.querySelector('.composer-quote-view:not(.composer-quote-bars)');
    const el = field.classList.contains('has-quotes') && view ? view : ta;
    const r = document.createRange();
    let top;
    if (el === view && view.firstChild) { r.selectNodeContents(view); top = r.getClientRects()[0]?.top; }
    if (top === undefined) top = el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).paddingTop);
    return { top, taTop: ta.getBoundingClientRect().top, layer: el === view ? 'view' : 'textarea',
      barH: document.querySelector('.memo-bar')?.getBoundingClientRect().height ?? null,
      actionsH: document.querySelector('.composer-actions')?.getBoundingClientRect().height ?? null,
      composerH: document.querySelector('.composer').getBoundingClientRect().height };
  });

  async function startLive(label) {
    await page.evaluate(() => {
      const ta = document.getElementById('composer-input');
      ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus();
    });
    const before = await page.evaluate(() => window.__TEST_FAKE_PCS__.length);
    await page.evaluate(() => { void window.__micDispatch('tap', 0); });
    await pollUntil(page, (n) => window.__TEST_FAKE_PCS__.length > n, before, { timeout: 5_000, label: `${label}: no peer opened` });
    await page.evaluate(() => { const p = window.__TEST_FAKE_PCS__; p[p.length - 1]._setConnectionState('connected'); });
    await pollUntil(page, () => {
      const bar = document.querySelector('.memo-bar.dictation-bar[data-mode="live"]');
      return bar && bar.querySelector('.memo-status')?.hidden;
    }, undefined, { timeout: 6_000, label: `${label}: the live row never left "Connecting…"` });
  }

  /** Review screenshot of the composer area (SMOKE_SHOTS=dir only). */
  const snap = async (name) => {
    const dir = process.env.SMOKE_SHOTS;
    if (!dir) return;
    const box = await page.evaluate(() => { const r = document.querySelector('.composer').getBoundingClientRect(); return { x: 0, y: Math.max(0, r.top - 24), width: window.innerWidth, height: r.height + 48 }; });
    await page.screenshot({ path: `${dir}/dictcorr-${name}.png`, clip: box });
  };

  const LIVE = 'we should chip the plan today. send the report now';
  const FINAL = 'We should ship the quarterly plan today. Send the report now.';
  const SAME = 'the plan is fine';

  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    for (const vp of [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 390, height: 844 }]) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      if (process.env.SMOKE_SHOTS) {   // review screenshots at 2x
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 2, mobile: false });
      }
      const tag = `${vp.name}/${theme}`;

      // 1. A correction: the changed words flash, then the flash goes.
      await startLive(tag);
      await user('we should chip the plan today.', true);
      await user('send the report now', true);
      await user('okay', false);
      await pollUntil(page, () => !!document.querySelector('.composer-quote-view .cq-muted'), undefined,
        { timeout: 4_000, label: `${tag}: phrase in progress never muted` });
      const during = await textTop();
      await snap(`${vp.name}-${theme}-1-during`);
      await page.evaluate((f) => { window.__DF_REPLY__ = { text: f, delayMs: 200 }; }, FINAL);
      await click('.memo-bar .memo-stop');
      // Finalised AND flashing: poll for the highlight, read what it covers.
      const flashed = await pollUntil(page, () => {
        const marks = [...document.querySelectorAll('.composer-quote-view:not(.composer-quote-bars) .cq-corrected')];
        return marks.length ? marks.map((m) => m.textContent) : false;
      }, undefined, { timeout: 8_000, label: `${tag}: no changed words were highlighted after finalising` });
      const afterText = await page.evaluate(() => document.getElementById('composer-input').value.trim());
      assert(afterText === FINAL, `${tag}: composer holds "${afterText}", expected the final transcript`);
      await snap(`${vp.name}-${theme}-2-flash`);
      console.log(`FLASHED ${tag} ${JSON.stringify(flashed)}`);
      const joined = flashed.join(' ');
      for (const w of ['We', 'ship', 'quarterly', 'Send']) assert(joined.includes(w), `${tag}: "${w}" changed but was not highlighted (${joined})`);
      for (const w of ['should', 'plan', 'today', 'report', 'now']) assert(!flashed.some((f) => f.split(/\s+/).includes(w)),
        `${tag}: unchanged word "${w}" was highlighted (${joined})`);
      // Typing keeps working on the flashing text, and a keystroke drops the flash at once.
      await page.evaluate(() => {
        const ta = document.getElementById('composer-input');
        ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
      });
      await page.keyboard.type('x');
      await pollUntil(page, () => !document.querySelector('.cq-corrected'), undefined, { timeout: 2_000, label: `${tag}: a keystroke did not drop the flash` });
      const typed = await page.evaluate(() => document.getElementById('composer-input').value);
      assert(typed.endsWith('x'), `${tag}: typing after finalise was lost`);

      // The text block did not move between dictating and done (4px bug).
      const after = await textTop();
      console.log(`SHIFT ${tag} during=${JSON.stringify(during)} after=${JSON.stringify(after)}`);
      assert(Math.abs(after.taTop - during.taTop) <= 1, `${tag}: composer text box moved ${after.taTop - during.taTop}px when dictation ended`);
      assert(Math.abs(after.top - during.top) <= 1, `${tag}: text moved ${after.top - during.top}px when dictation ended`);
      assert(Math.abs(after.composerH - during.composerH) <= 1, `${tag}: composer height ${during.composerH} -> ${after.composerH}`);

      // 2. The flash fades by itself (no keystroke): redo and poll for removal.
      await startLive(tag + ' (2)');
      await user('we should chip the plan today.', true);
      await user('send the report now', true);
      await pollUntil(page, () => document.getElementById('composer-input').value.includes('send the report'), undefined, { timeout: 4_000, label: `${tag}: live text missing` });
      await click('.memo-bar .memo-stop');
      await pollUntil(page, () => !!document.querySelector('.cq-corrected'), undefined, { timeout: 8_000, label: `${tag}: second correction never flashed` });
      await snap(`${vp.name}-${theme}-3-flash2`);
      await pollUntil(page, () => !document.querySelector('.cq-corrected') && !document.querySelector('.composer-field.has-quotes'), undefined,
        { timeout: 5_000, label: `${tag}: the highlight never went away` });
      await snap(`${vp.name}-${theme}-4-faded`);

      // 3. Final identical to live: no highlight, ever.
      await page.evaluate(() => { const ta = document.getElementById('composer-input'); ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); });
      await startLive(tag + ' (same)');
      await user(SAME, true);
      await pollUntil(page, (s) => document.getElementById('composer-input').value.trim() === s, SAME, { timeout: 4_000, label: `${tag}: same text missing` });
      await page.evaluate((f) => { window.__DF_REPLY__ = { text: f, delayMs: 200 }; }, SAME);
      await click('.memo-bar .memo-stop');
      await pollUntil(page, () => !document.querySelector('.memo-bar'), undefined, { timeout: 6_000, label: `${tag}: dictation never ended (same)` });
      await new Promise((r) => setTimeout(r, 500));
      assert(!(await page.evaluate(() => !!document.querySelector('.cq-corrected'))), `${tag}: identical final text was highlighted`);
      await page.evaluate(() => { window.__DF_REPLY__ = null; });
      log(`${tag} ✓ flash on changed words only, fades, no shift, none when identical`);
    }
  }
  await resetServerSettings(page, { dictateRealtime: true });
  log('PASS: corrections are highlighted briefly; the text block does not move when dictation ends');
}
