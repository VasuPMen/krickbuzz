import { AppError } from '../utils/AppError.js';
import { safeError } from '../config/logger.js';
import { databaseOutcomeUnknown, databaseUnavailable, isTransientConnectionError } from '../repositories/connectionRetry.js';

/** Returns a 404 JSON response for unmatched routes. */
export function notFound(req, res) {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: 'Route not found', requestId: req.id },
  });
}

/** Requests the web framework itself refuses: a path that cannot be decoded, a body that is too large or in an unknown encoding. */
const REFUSED = { 400: ['BAD_REQUEST', 'The request could not be read'], 413: ['PAYLOAD_TOO_LARGE', 'The request is too large'], 415: ['UNSUPPORTED_MEDIA_TYPE', 'The request encoding is not supported'] };

/**
 * A lost database is a temporary condition, not a fault in the server. A read can simply be repeated. For anything else the
 * change may already have been saved, unless no connection was ever available (P2024, or a client that never connected).
 */
function databaseLost(err, method) {
  const neverConnected = err?.name === 'PrismaClientInitializationError' || err?.code === 'P2024';
  if (neverConnected || (method === 'GET' && isTransientConnectionError(err))) return databaseUnavailable();
  return isTransientConnectionError(err) ? databaseOutcomeUnknown() : null;
}

/**
 * Central error handler. Known errors return their own status and message.
 * Unknown errors return a generic 500, and details go only to the server log.
 */
export function createErrorHandler(logger) {
  // Express requires the four-argument signature to recognise an error handler.
  // eslint-disable-next-line no-unused-vars
  return (thrown, req, res, next) => {
    if (res.headersSent) return next(thrown);
    const lost = databaseLost(thrown, req.method);
    if (lost) logger?.warn({ error: safeError(thrown), requestId: req.id }, 'database not reachable');
    const err = lost ?? thrown;

    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON', requestId: req.id },
      });
    }

    if (err?.name === 'ZodError') {
      // Report field paths and messages only, never the submitted values.
      return res.status(422).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
          requestId: req.id,
        },
      });
    }

    if (err instanceof AppError) {
      return res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
          requestId: req.id,
        },
      });
    }

    if (REFUSED[err?.status]) {
      const [code, message] = REFUSED[err.status];
      return res.status(err.status).json({ error: { code, message, requestId: req.id } });
    }

    // Stack traces are not logged: they can include request-derived values and driver text.
    logger?.error({ error: safeError(err), requestId: req.id }, 'unhandled error');
    return res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: req.id },
    });
  };
}
