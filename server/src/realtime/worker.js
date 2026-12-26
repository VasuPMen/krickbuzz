/**
 * Runs `step` when woken, at startup, and with growing pauses after a failure. While there was recent work it also sweeps
 * for anything left by another process. An idle server does not poll, so the database can sleep.
 *
 * `step` handles one batch and resolves to { worked, more, failed, busy }. It must not throw. Only one step runs at a time.
 */
export function createWorker({ step, sweepMs = 15_000, activeMs = 600_000, retryMs = 500, maxRetryMs = 30_000 }) {
  let timer = null;
  let running = null;
  let again = false;
  let stopped = false;
  let failures = 0;
  let lastActivity = Date.now();

  async function drain() {
    let result;
    do {
      again = false;
      result = await step();
      if (result.worked) lastActivity = Date.now();
    } while (!stopped && !result.failed && !result.busy && (result.more || again));
    failures = result.failed ? failures + 1 : 0;
    if (stopped) return;
    if (result.failed) schedule(Math.min(retryMs * 2 ** (failures - 1), maxRetryMs));
    else if (result.busy) schedule(retryMs);
    else if (Date.now() - lastActivity < activeMs) schedule(sweepMs);
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
    timer.unref?.();
  }

  function run() {
    if (stopped) return running;
    clearTimeout(timer);
    if (running) again = true;
    else running = drain().finally(() => { running = null; if (again && !stopped) run(); });
    return running;
  }

  return {
    start: run,
    /** Called after a score was committed. */
    wake() { lastActivity = Date.now(); return run(); },
    async stop() { stopped = true; clearTimeout(timer); await running; },
  };
}
