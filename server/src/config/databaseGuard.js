/**
 * Refuses to use a known production database from local development or tests.
 *
 * Only endpoint identifiers are compared (the part of the Neon host before the first dot, with any
 * "-pooler" or compute suffix removed). No credentials are stored here, and error messages never include
 * the URL, so a rejected configuration cannot leak secrets into logs.
 *
 * Known production endpoint identifiers are listed below, and more can be added at runtime through the
 * PRODUCTION_DATABASE_ENDPOINTS environment variable (comma-separated endpoint identifiers).
 */
export const KNOWN_PRODUCTION_ENDPOINTS = Object.freeze(['ep-hidden-bird-br09fiov']);

/** Returns the Neon endpoint identifier of a connection URL, or null when it cannot be read. */
export function endpointIdOf(connectionUrl) {
  if (typeof connectionUrl !== 'string' || connectionUrl.trim() === '') return null;
  let host;
  try {
    host = new URL(connectionUrl.trim()).hostname;
  } catch {
    return null;
  }
  // "ep-x-y-z-pooler" and "ep-x-y-z-compute" both belong to endpoint "ep-x-y-z".
  return host.split('.')[0].replace(/-pooler$/, '');
}

/**
 * Throws if the URL targets a known production endpoint. Returns silently otherwise.
 * `extraProductionEndpoints` comes from PRODUCTION_DATABASE_ENDPOINTS.
 */
export function assertNotProductionDatabase(connectionUrl, { extraProductionEndpoints = [], context = 'DATABASE_URL' } = {}) {
  const endpoint = endpointIdOf(connectionUrl);
  if (!endpoint) return;
  const blocked = new Set([...KNOWN_PRODUCTION_ENDPOINTS, ...extraProductionEndpoints.map((e) => e.trim()).filter(Boolean)]);
  const matches = [...blocked].some((known) => endpoint === known || endpoint.startsWith(`${known}-`));
  if (matches) {
    throw new Error(`${context} points at a known production database endpoint. Refusing to start. Point it at the development or test database instead.`);
  }
}

/**
 * Startup check. Outside production, a known production database is refused before any connection is opened. The
 * deployed server (NODE_ENV=production) is the one process that is meant to use that database, so it is not blocked.
 */
export function assertStartupDatabase(config, env = process.env) {
  if (config.NODE_ENV === 'production') return;
  assertNotProductionDatabase(config.DATABASE_URL, { extraProductionEndpoints: productionEndpointsFromEnv(env) });
}

/** Reads the extra production endpoints from the environment (identifiers only). */
export function productionEndpointsFromEnv(env = process.env) {
  return (env.PRODUCTION_DATABASE_ENDPOINTS ?? '').split(',');
}
