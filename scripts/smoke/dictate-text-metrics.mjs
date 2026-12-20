// The words you dictate must look the same while they arrive as after the
// dictation ends (owner, 2026-12-20: "the font is different for dictation mode
// versus the final text ... the overall size of the text really jumps and
// looks smaller after the dictation finalizes").
//
// While dictating, the composer draws its text through the quote/muted view
// (composerQuotes.ts: a div BEHIND a transparent textarea) so the phrase in
// progress can be muted; afterwards the textarea's own glyphs are the visible
// ones. Both must therefore share ONE definition of text metrics, and the
// composer must not change its text column when the dictation row goes away.
//
// Measured at desktop (1280×800) and phone (390×844) widths, for a ~40-word
// sentence (wraps; two-row composer both before and after) and for a short
// one (one-row .compact composer after, two-row while dictating).
// The finalised state is POLLED for, never sampled once.
//
// Mocked at the data-channel level exactly like dictate-live-row.

import { waitForReady, resetServerSettings, assert, pollUntil, shot } from './lib.mjs';

export const NAME = 'dictate-text-metrics';
export const DESCRIPTION = 'Dictated text keeps its font, size, line height and wrapping from the live dictation view to the finalised composer';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const LONG = 'So I was thinking that when we talk to the agent about the quarterly planning document we should really keep the summary short, list the three open risks first, and then ask for a recommendation before anybody starts editing the shared spreadsheet this afternoon.';
const HUGE = Array(8).fill(LONG).join(' ');
const SHORT = 'Add a section about where we landed.';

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
    settings.set('dictationTwoPass', false);
  });

  const user = (text, isFinal) => page.evaluate(({ t, f }) =>
    window.__bridge({ type: 'transcript', role: 'user', text: t, is_final: f }), { t: text, f: isFinal });

  /** What the eye sees as the composer's text, and what decides where it wraps. */
  const measure = () => page.evaluate(() => {
    const field = document.querySelector('.composer-field');
    const ta = document.getElementById('composer-input');
    const view = field.querySelector('.composer-quote-view:not(.composer-quote-bars)');
    const visible = field.classList.contains('has-quotes') && view ? view : ta;
    const props = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing',
      'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'boxSizing', 'textRendering',
      'fontKerning', 'fontFeatureSettings', 'fontVariantLigatures', 'webkitTextSizeAdjust'];
    const describe = (el) => {
      const cs = getComputedStyle(el);
      const o = {};
      for (const p of props) o[p] = cs[p];
      const px = (v) => parseFloat(v) || 0;
      const bb = el.getBoundingClientRect();
      o.width = bb.width; o.top = Math.round(bb.top * 10) / 10; o.left = Math.round(bb.left * 10) / 10; o.height = Math.round(bb.height * 10) / 10;
      o.contentWidth = el.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight);
      return o;
    };
    // Lines: of the textarea by its scroll height, of the view by its glyph boxes.
    const taCs = getComputedStyle(ta);
    const lh = parseFloat(taCs.lineHeight);
    const taLines = Math.round((ta.scrollHeight - parseFloat(taCs.paddingTop) - parseFloat(taCs.paddingBottom)) / lh);
    let viewLines = null;
    if (view && getComputedStyle(view).display !== 'none') {
      const r = document.createRange();
      r.selectNodeContents(view);
      viewLines = new Set(Array.from(r.getClientRects()).filter((x) => x.width > 0).map((x) => Math.round(x.top))).size;
    }
    return {
      layer: visible === ta ? 'textarea' : 'view',
      compact: document.querySelector('.composer').classList.contains('compact'),
      textarea: describe(ta), view: view ? describe(view) : null,
      visible: describe(visible),
      lines: visible === ta ? taLines : viewLines, taLines,
      value: ta.value,
    };
  });
  const key = (m) => ({
    fontFamily: m.visible.fontFamily, fontSize: m.visible.fontSize, lineHeight: m.visible.lineHeight,
    letterSpacing: m.visible.letterSpacing, wordSpacing: m.visible.wordSpacing, fontWeight: m.visible.fontWeight,
  });
  const dump = (tag, m) => console.log(`METRICS ${tag} ${JSON.stringify({ layer: m.layer, compact: m.compact, lines: m.lines,
    visible: m.visible, textarea: m.textarea, view: m.view })}`);

  const click = (sel) => page.evaluate((s) => document.querySelector(s)?.click(), sel);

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

  for (const vp of [{ name: 'desktop', width: 1280, height: 800 }, { name: 'phone', width: 390, height: 844 }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    for (const [kind, text] of [['long', LONG], ['short', SHORT], ['huge', HUGE]]) {
      const tag = `${vp.name}/${kind}`;
      // Most of the sentence is final; its last words are still the phrase in progress
      // (drawn muted, through the view) — that is what he sees while talking.
      const words = text.split(' ');
      const done = words.slice(0, -4).join(' ');
      const tail = words.slice(-4).join(' ');
      await startLive(tag);
      // Each transcript is one phrase (the bridge's envelopes are not cumulative).
      await user(done, true);
      await user(tail, false);
      await user(tail, true);
      await pollUntil(page, (want) => document.getElementById('composer-input').value.trim() === want, text,
        { timeout: 4_000, label: `${tag}: the dictated phrases never joined into the sentence` });
      // One more phrase in progress, so the muted view is what is on screen while he talks.
      await user('okay', false);
      await pollUntil(page, () => {
        const v = document.querySelector('.composer-quote-view:not(.composer-quote-bars)');
        return !!v && getComputedStyle(v).display !== 'none' && !!v.querySelector('.cq-muted');
      }, undefined, { timeout: 4_000, label: `${tag}: the phrase in progress never showed muted in the view` });
      const live = await measure();
      await shot(page, `dictate-metrics-${kind}-live`);
      await click('.memo-bar .memo-stop');
      await pollUntil(page, () => !document.querySelector('.memo-bar')
        && !document.querySelector('.composer-quote-view .cq-muted')
        && !document.querySelector('.composer-field.has-quotes'), undefined,
      { timeout: 6_000, label: `${tag}: dictation never finished (row, muted view or quote layer still up)` });
      await page.evaluate(() => document.getElementById('composer-input').blur());
      // Poll until the composer has settled in its post-dictation layout, then measure.
      const final = await pollUntil(page, async () => {
        const ta = document.getElementById('composer-input');
        return ta.value.length > 0 && !document.querySelector('.memo-bar');
      }, undefined, { timeout: 4_000, label: `${tag}: composer never settled` }).then(measure);
      await shot(page, `dictate-metrics-${kind}-final`);
      dump(`${tag} live`, live);
      dump(`${tag} final`, final);

      const a = key(live), b = key(final);
      for (const k of Object.keys(a)) {
        assert(a[k] === b[k], `${tag}: ${k} differs between dictating (${a[k]}) and finalised (${b[k]})`);
      }
      assert(live.layer === 'view', `${tag}: expected the view to carry the live text, got ${live.layer}`);
      // The view and the textarea under it must agree, or the caret sits beside the wrong letter.
      for (const k of ['fontFamily', 'fontSize', 'lineHeight', 'letterSpacing', 'paddingLeft', 'paddingRight', 'paddingTop']) {
        assert(live.view[k] === live.textarea[k], `${tag}: view ${k} ${live.view[k]} != textarea ${live.textarea[k]}`);
      }
      // The same words on the same lines, as far as the controls around the field allow.
      assert(live.lines === final.lines, `${tag}: the text wrapped on ${live.lines} line(s) while dictating, ${final.lines} after`);
      assert(Math.abs(live.visible.contentWidth - final.visible.contentWidth) < 1.5,
        `${tag}: text column was ${live.visible.contentWidth}px while dictating, ${final.visible.contentWidth}px after`);
      assert(live.visible.paddingLeft === final.visible.paddingLeft,
        `${tag}: text starts ${live.visible.paddingLeft} in from the field edge while dictating, ${final.visible.paddingLeft} after`);
      log(`${tag} ✓ same font, size, line height, ${live.lines} line(s), column ${Math.round(final.visible.contentWidth)}px`);
    }
  }
  await resetServerSettings(page, { dictateRealtime: true });
  log('PASS: dictated text keeps its metrics from the live view to the finalised composer');
}
