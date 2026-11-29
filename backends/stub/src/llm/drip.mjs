// Drip LLM — streams a canned markdown reply a few words at a time, like a
// real model does. For latency rigs (typing while a reply streams): the
// reply is deterministic, costs nothing, and its size and pace are knobs.
//
// Selected via AGENT_LLM=drip.
//   AGENT_LLM_DRIP_WORDS   total words in the reply          (default 600)
//   AGENT_LLM_DRIP_MS      pause between chunks, ms          (default 30)
//   AGENT_LLM_DRIP_CHUNK   words per chunk                   (default 3)

const PARAGRAPH = 'The useful comparison is not which method scores highest on a benchmark, but which one keeps working when the deployment changes underneath it. A policy that needs the scene to match its training distribution is a demo; one that degrades gracefully is a product.';

function essay(words) {
  const out = [];
  let n = 0;
  for (let section = 1; n < words; section++) {
    out.push(`\n\n## Section ${section}\n\n`); 
    for (const w of PARAGRAPH.split(' ')) { out.push(w + ' '); if (++n >= words) break; }
    if (n < words) {
      out.push('\n\n');
      for (const item of ['- **Retention** under distribution shift ', '- `control` handover during assistance ', '- cost per deployed hour ']) {
        out.push(item + '\n'); n += 4;
      }
    }
  }
  return out;
}

export class DripLLM {
  name = 'drip';

  /** @param {{ words?: number, ms?: number, chunk?: number }} opts */
  constructor({ words, ms, chunk } = {}) {
    this.words = Number(words) > 0 ? Number(words) : 600;
    this.ms = Number(ms) >= 0 ? Number(ms) : 30;
    this.chunk = Number(chunk) > 0 ? Number(chunk) : 3;
  }

  /** A user message may override the knobs for its own reply:
   *  "drip:words=2500,ms=30,chunk=3 …" — so one rig can seed a long
   *  transcript fast and then stream slowly.
   *  @param {Array<{role: string, content: string}>} messages */
  async *stream(messages) {
    let { words, ms, chunk } = this;
    const last = [...(messages || [])].reverse().find((m) => m.role === 'user');
    const spec = /drip:([a-z0-9=,]+)/i.exec(String(last?.content ?? ''));
    for (const kv of spec ? spec[1].split(',') : []) {
      const [k, v] = kv.split('=');
      const n = Number(v);
      if (k === 'words' && n > 0) words = n;
      if (k === 'ms' && n >= 0) ms = n;
      if (k === 'chunk' && n > 0) chunk = n;
    }
    const parts = essay(words);
    for (let i = 0; i < parts.length; i += chunk) {
      yield parts.slice(i, i + chunk).join('');
      if (ms) await new Promise((r) => setTimeout(r, ms));
    }
  }
}
