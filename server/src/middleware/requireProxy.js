import { createHash, timingSafeEqual } from 'node:crypto';
import { AppError } from '../utils/AppError.js';

export const PROXY_HEADER = 'x-krikbuzz-proxy';
/** The hosting platform calls this one directly to see whether the process is up. */
const OPEN_PATH = '/api/health/live';
const digest = (value) => createHash('sha256').update(value).digest();

/**
 * Accepts only requests that the website passed on, which carry a secret header. The API trusts the visitor's address from
 * X-Forwarded-For, and only the website reports it truthfully: someone calling the API directly could invent an address for
 * every request and get around the rate limits. WebSocket connections do not pass through here and use no address.
 */
export function requireProxy(secret) {
  const expected = digest(secret);
  return function checkProxy(req, res, next) {
    if (req.path === OPEN_PATH || timingSafeEqual(digest(req.get(PROXY_HEADER) ?? ''), expected)) return next();
    return next(new AppError(403, 'USE_THE_WEBSITE', 'Please use the Krikbuzz Live website'));
  };
}
