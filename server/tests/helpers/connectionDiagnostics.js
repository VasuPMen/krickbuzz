// Test-side diagnostics for Prisma connect and disconnect. Observation only: the wrapped method is called exactly as
// before, its result or error is returned unchanged, and no retry or timeout is added. Log lines carry the client
// label, the phase, elapsed milliseconds and a sanitized error description. Never a URL, credential, SQL or env value.
import { sanitizeError } from './sanitizeError.js';

const log = (line) => console.log(`[CONNDIAG] ${line}`);

/**
 * Instruments $connect and $disconnect on one Prisma client instance.
 * `label` identifies the client, for example adminOps-dbMain or concurrency-dbA.
 */
export function instrumentClient(client, label) {
  for (const phase of ['$connect', '$disconnect']) {
    const original = client[phase].bind(client);
    client[phase] = async (...args) => {
      const started = Date.now();
      const kind = phase === '$connect' ? 'connect' : 'disconnect';
      log(`${label} ${kind} start`);
      try {
        const result = await original(...args);
        log(`${label} ${kind} ok elapsed=${Date.now() - started}ms`);
        return result;
      } catch (error) {
        const described = sanitizeError(error, 1);
        log(`${label} ${kind} FAILED elapsed=${Date.now() - started}ms name=${described.name} code=${described.code} `
          + `sqlstate=${described.sqlstate} classification=${phase === '$connect' ? 'connection-setup' : 'cleanup'} `
          + `message="${described.message}"`);
        throw error;
      }
    };
  }
  return client;
}
