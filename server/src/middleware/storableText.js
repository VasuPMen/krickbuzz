import { AppError } from '../utils/AppError.js';

/** PostgreSQL cannot store a zero byte or half of a surrogate pair, so such text is refused before any route sees it. */
const storable = (value) => {
  if (typeof value === 'string') return !value.includes('\0') && value.isWellFormed();
  if (value === null || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, item]) => storable(key) && storable(item));
};

export function requireStorableText(req, res, next) {
  // A malformed path is left to the router, which answers 400.
  if (/%00/.test(req.path) || !storable(req.query) || !storable(req.body)) {
    return next(new AppError(422, 'INVALID_TEXT', 'The request contains characters that are not allowed'));
  }
  return next();
}
