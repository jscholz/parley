// IDs are frame-local. If a field repeats, keep the last ID the caller accepts.
export async function* sseFrames<T>(
  body: ReadableStream<Uint8Array>,
  parseId: (value: string) => T | null,
): AsyncGenerator<{ event: string; id: T | null; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let event = '';
  let id: T | null = null;
  let data: string[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return;
      const lines = (pending + decoder.decode(chunk.value, { stream: true })).split(/\r?\n/);
      pending = lines.pop()!;
      for (const line of lines) {
        if (line === '') {
          if (data.length) yield { event, id, data: data.join('\n') };
          event = '';
          id = null;
          data = [];
        } else if (line.startsWith('event:')) {
          event = line.slice(6).trim();
        } else if (line.startsWith('id:')) {
          id = parseId(line.slice(3).trim()) ?? id;
        } else if (line.startsWith('data:')) {
          // SSE removes only one optional space after the colon.
          data.push(line.slice(line[5] === ' ' ? 6 : 5));
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
