// JPEGs are optional. Keep a short local backlog while the camera runs,
// without competing with durable microphone storage or delaying stop.
export function frameBuffer(send: (body: Blob, takenAt: number) => Promise<void>, limit = 8 * 1024 * 1024) {
  const queue: Array<{ body: Blob; takenAt: number }> = [];
  let bytes = 0;
  let draining: Promise<void> | undefined;
  async function drain() {
    while (queue.length) {
      const frame = queue[0];
      await send(frame.body, frame.takenAt);
      bytes -= frame.body.size;
      queue.shift();
    }
  }
  return (body: Blob, takenAt: number): Promise<void> => {
    if (bytes + body.size <= limit) {
      queue.push({ body, takenAt });
      bytes += body.size;
    }
    // A full backlog still gets a chance to drain on the next camera tick.
    return draining ??= drain().finally(() => { draining = undefined; });
  };
}
