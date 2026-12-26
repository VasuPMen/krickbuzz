// Sanitized error description for test diagnostics. It never returns a URL, host, credential or token.
// It reports the error's name and constructor, Prisma code and metadata keys, SQLSTATE, the application code and
// status, and the cause chain. Messages are reduced to their first non-blank line, with redaction applied.

const redact = (text) => String(text ?? '')
  .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`]+/gi, '[redacted-url]')
  .replace(/[^\s"'`@]+@[^\s"'`]+/g, '[redacted]')
  .replace(/npg_[A-Za-z0-9]+/g, '[redacted]')
  .replace(/(password|passwd|token|secret|apikey|api_key)\s*[=:]\s*\S+/gi, '$1=[redacted]')
  .replace(/\b[a-z0-9-]+(\.[a-z0-9-]+)*\.(neon\.tech|aws\.neon\.tech)\b/gi, '[redacted-host]')
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[redacted-ip]');

// Prisma puts PostgreSQL's SQLSTATE in the message for some errors (for example: PostgresError { code: "40P01" }).
const sqlstateFromText = (text) => (String(text ?? '').match(/code:\s*"([0-9A-Z]{5})"/) ?? [])[1] ?? null;

const firstLine = (text) => redact(text).split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';

/** Describes one error, following its cause chain up to `depth` levels. */
export function sanitizeError(error, depth = 3) {
  if (error == null) return null;
  if (typeof error !== 'object') return { value: redact(String(error)).slice(0, 160) };
  const meta = error.meta && typeof error.meta === 'object' ? error.meta : {};
  const described = {
    name: error.name ?? null,
    constructor: error.constructor?.name ?? null,
    code: error.code ?? null,
    sqlstate: typeof meta.code === 'string' ? meta.code : sqlstateFromText(error.message),
    statusCode: error.statusCode ?? null,
    metaKeys: Object.keys(meta),
    prismaModelName: meta.modelName ?? null,
    prismaTargetType: Array.isArray(meta.target) ? 'array' : typeof meta.target,
    message: firstLine(error.message).slice(0, 200),
    messageLength: String(error.message ?? '').length,
  };
  if (error.cause && depth > 0) described.cause = sanitizeError(error.cause, depth - 1);
  return described;
}
