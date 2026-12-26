import { useAuthStore } from '../stores/authStore.js';

/**
 * Base URL for the API. Empty in development (Vite proxies /api).
 * Set VITE_API_BASE_URL only for builds where the API is on another origin.
 */
const BASE_URL = import.meta.env?.VITE_API_BASE_URL ?? '';
export { BASE_URL as API_BASE_URL };

/** Pause before retrying a lost refresh race, so the winner's cookie is stored first. */
const ROTATION_RETRY_DELAY_MS = 300;

export class ApiError extends Error {
  constructor(status, code, message, requestId, details, payload) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
    // The whole answer, for the few errors that carry data, such as a health report.
    this.payload = payload;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(path, { method, body, signal, token, client }) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (client) headers['X-Krikbuzz-Client'] = 'web';
  return fetch(`${BASE_URL}/api${path}`, {
    method,
    credentials: 'include',
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
}

async function readError(response) {
  const payload = await response.json().catch(() => null);
  const error = payload?.error;
  return new ApiError(
    response.status,
    error?.code ?? 'HTTP_ERROR',
    error?.message ?? (response.status >= 500 ? 'The service cannot be reached right now. Please try again shortly.' : `Request failed with status ${response.status}`),
    error?.requestId,
    error?.details,
    payload,
  );
}

/**
 * Calls /auth/refresh. A lost race (SESSION_ROTATING) means another request in this browser just
 * rotated the token and stored a new cookie. Retry once after a short pause instead of signing out.
 * A refusal clears the session. A temporary failure (the server or database is away, or too many requests) keeps it, so an
 * operator is not sent to the sign-in page in the middle of an over.
 */
export async function refreshSession() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await send('/auth/refresh', { method: 'POST', client: true });
    if (response.ok) {
      const payload = await response.json();
      useAuthStore.getState().setSession({ user: payload.user, accessToken: payload.accessToken });
      return payload;
    }
    const error = await readError(response);
    if (error.code === 'SESSION_ROTATING' && attempt === 0) {
      await sleep(ROTATION_RETRY_DELAY_MS);
      continue;
    }
    if (response.status >= 500 || response.status === 429) throw error;
    // Any other failure, or a second lost race, means this browser cannot recover the session.
    useAuthStore.getState().clearSession();
    throw error;
  }
  return null;
}

let refreshInFlight = null;

/**
 * One shared refresh per tab: concurrent 401s trigger a single refresh, not several. Resolves to null when the user has to
 * sign in again, and rejects when the server could not answer.
 */
export function refreshAccessToken() {
  if (!refreshInFlight) {
    refreshInFlight = refreshSession()
      .then((payload) => payload.accessToken)
      .catch((error) => {
        if (useAuthStore.getState().status === 'anonymous') return null;
        throw error;
      })
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

/**
 * Fetch wrapper. Attaches the in-memory access token. On a 401 it tries one silent refresh and
 * retries once. Failed refresh clears the session, so protected routes redirect to login.
 */
export async function apiRequest(path, { method = 'GET', body, signal, auth = false, client = false } = {}) {
  let token = auth ? useAuthStore.getState().accessToken : null;
  let response = await send(path, { method, body, signal, token, client });

  if (auth && response.status === 401 && !path.startsWith('/auth/')) {
    token = await refreshAccessToken();
    if (token) response = await send(path, { method, body, signal, token, client });
  }

  if (response.status === 204) return null;
  if (!response.ok) throw await readError(response);
  return response.json();
}
