import { rateLimit } from 'express-rate-limit';

/**
 * Per-IP limiter for authentication endpoints. The response uses the standard error shape
 * so clients can handle it like any other failure.
 */
export function createRateLimiter({ max = 20, windowMs = 15 * 60 * 1000 } = {}) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many attempts. Please wait before trying again.',
          requestId: req.id,
        },
      });
    },
  });
}
