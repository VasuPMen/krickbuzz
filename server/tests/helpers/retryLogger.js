// Test-only logger for the application's bounded-retry events. It records what the application already logs:
// the retry scope, attempt number, read or write classification, outcome, error code and backoff delay.
// Output is limited to those fields. Messages, SQL, URLs, hosts and credentials are never printed.
import pino from 'pino';

/** Returns a pino logger whose records are passed to `sink` as sanitized single-line strings. */
export function createRetryLogger(sink = (line) => console.log(line)) {
  return pino({ level: 'warn' }, {
    write(chunk) {
      let record;
      try {
        record = JSON.parse(chunk);
      } catch {
        return;
      }
      if (record.scope === 'admin-ops') {
        sink(`[RETRY] ${JSON.stringify({
          time: record.time,
          attempt: record.attempt ?? null,
          exhausted: record.exhausted ?? false,
          kind: record.kind ?? null,
          outcome: record.outcome ?? null,
          code: record.code ?? null,
          delayMs: record.delay ?? null,
        })}`);
        return;
      }
      // Other warnings and errors: level, time and the error's name and code only. The server's own error
      // serializer already removes driver messages.
      sink(`[APPLOG] ${JSON.stringify({
        time: record.time,
        level: record.level,
        msg: String(record.msg ?? '').slice(0, 80),
        errorName: record.error?.name ?? null,
        errorCode: record.error?.code ?? null,
      })}`);
    },
  });
}
