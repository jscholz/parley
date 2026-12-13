// Preparing a reply to be read aloud: strip what does not read well, then
// cut into sentence-sized pieces. Same rules as the web client's
// src/audio/turn-based/tts.ts (cleanForTts / chunkForTts), which this
// replaces for saved messages: the server now does the preparation once
// for every client (GET /api/parley/speech/…, see speech.ts).

export const CHUNK_TARGET = 260;
export const CHUNK_MAX = 360;
/** The opening piece is kept to about one short sentence: Deepgram sends
 *  speech at roughly the speed it is spoken, so the first sound of a short
 *  piece is ready sooner and later pieces synthesize behind it. */
export const FIRST_CHUNK_MAX = 90;
export const MAX_REPLY_CHARS = 6000;

/** A scheduled job's output arrives wrapped; read the output, not the wrapper. */
const CRON_RE = /^Cronjob Response:\s*.+?\s*\n\(job_id:\s*[^)]+\)\s*\n-+\s*\n+([\s\S]*?)(?:\n+To stop or manage this job[^\n]*\.?\s*)?$/;

export function cleanForSpeech(text: string): string {
  let t = String(text || '');
  const cron = CRON_RE.exec(t);
  if (cron) t = cron[1];
  t = t.replace(/^\[[A-Za-z0-9_\- ]+\]\s*/, '');
  t = t.replace(/```[\s\S]*?```/g, '[code block]');
  t = t.replace(/`([^`]+)`/g, '$1');
  t = t.replace(/\*\*([^*]+)\*\*/g, '$1');
  t = t.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?)]|$)/g, '$1$2');
  t = t.replace(/(^|[\s(])_([^_\n]+)_(?=[\s.,!?)]|$)/g, '$1$2');
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1');   // [label](url) reads as its label
  t = t.replace(/^[\s]*[-*•]\s+/gm, '');
  t = t.replace(/^#+\s+/gm, '');
  t = t.replace(/https?:\/\/[^\s<)\]"']+/g, '(link)');
  t = t.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu, '');
  t = t.replace(/\*/g, '');
  t = t.replace(/^[#\-\s]+$/gm, '');
  t = t.replace(/\s+/g, ' ').trim();
  return t.slice(0, MAX_REPLY_CHARS);
}

/** Ordered pieces cut at sentence ends: a short opening piece, then pieces
 *  of about CHUNK_TARGET characters. A sentence longer than CHUNK_MAX is cut
 *  at a space. Joining the pieces with a space gives back the text. */
export function chunkForSpeech(text: string): string[] {
  const t = (text || '').trim();
  if (!t) return [];
  const sentences = (t.match(/[^.!?]+[.!?]+(?:["')\]]+)?\s*|[^.!?]+$/g) || [t]).map((s) => s.trim()).filter(Boolean);
  const chunks: string[] = [];
  if (sentences.length) {
    const first = sentences[0];
    if (first.length <= FIRST_CHUNK_MAX) {
      chunks.push(first);
      sentences.shift();
    } else {
      const cut = first.lastIndexOf(' ', FIRST_CHUNK_MAX);
      if (cut > 0) {
        chunks.push(first.slice(0, cut).trim());
        sentences[0] = first.slice(cut).trim();
      }
    }
  }
  let buf = '';
  const flush = () => { if (buf.trim()) chunks.push(buf.trim()); buf = ''; };
  for (const raw of sentences) {
    let s = raw;
    while (s.length > CHUNK_MAX) {
      let cut = s.lastIndexOf(' ', CHUNK_MAX);
      if (cut <= 0) cut = CHUNK_MAX;
      flush();
      chunks.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
    }
    if (buf && (buf.length + 1 + s.length) > CHUNK_TARGET) flush();
    buf = buf ? `${buf} ${s}` : s;
  }
  flush();
  return chunks.filter(Boolean);
}
