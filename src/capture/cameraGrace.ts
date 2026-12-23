// A re-acquisition can synchronously fail its first segment. Only a
// recording that survives that turn restores the camera controls.
export function cameraGrace(expire: () => void, now = () => performance.now()) {
  let deadline: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    clearTimeout(timer);
    timer = deadline = undefined;
  }
  function interrupt() {
    deadline ??= now() + 5000;
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(0, deadline - now()));
  }
  function recording(signal: AbortSignal) {
    queueMicrotask(() => {
      if (signal.aborted || deadline == null) return;
      if (now() >= deadline) expire();
      else clear();
    });
  }
  return { interrupt, recording, clear };
}
