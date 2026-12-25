import { AppError } from '../utils/AppError.js';

/** Returns a 404 JSON response for unmatched routes. */
export function notFound(req, res) {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: 'Route not found', requestId: req.id },
  });
}

/**
 * Central error handler. Known errors return their own status and message.
 * Unknown errors return a generic 500, and details go only to the server log.
 */
export function createErrorHandler(logger) {
  // Express requires the four-argument signature to recognise an error handler.
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);

    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON', requestId: req.id },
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

    logger?.error({ err, requestId: req.id }, 'unhandled error');
    return res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId: req.id },
    });
  };
}
