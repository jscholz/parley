// Outside calls the proxy always uses Deepgram, independent of bridge settings.
export interface ReadAloud {
  readonly id: string;
  readonly defaultVoice: string;
  readonly unavailableReason?: string;
  synthesize(text: string, voice: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
}

export class SynthesisError extends Error {
  readonly status: number;
  constructor(status: number, detail: string) {
    super(detail);
    this.status = status;
  }
}

export const DEEPGRAM_AURA_ID = 'deepgram_aura';

export function deepgramReadAloud(key: string, request: typeof fetch = fetch): ReadAloud {
  return {
    id: DEEPGRAM_AURA_ID,
    defaultVoice: 'aura-2-thalia-en',
    unavailableReason: key ? undefined : 'Reading replies aloud outside a call needs a Deepgram key for now. The selected text-to-speech provider is used in calls.',
    async synthesize(text, voice, signal) {
      const response = await request(
        `https://api.deepgram.com/v1/speak?model=${encodeURIComponent(voice)}&encoding=mp3`, {
          method: 'POST', signal,
          headers: { Authorization: `Token ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
        });
      if (!response.ok || !response.body) {
        throw new SynthesisError(response.status, await response.text().catch(() => ''));
      }
      return response.body;
    },
  };
}
