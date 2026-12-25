/**
 * Base URL for the API. Empty in development (Vite proxies /api).
 * Set VITE_API_BASE_URL only for builds where the API is on another origin.
 */
const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';

export class ApiError extends Error {
  constructor(status, code, message, requestId) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

/** Fetch wrapper that returns parsed JSON or throws a typed ApiError. */
export async function apiRequest(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch(`${BASE_URL}/api${path}`, {
    method,
    credentials: 'include',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    // 503 health responses carry a body; other errors carry error.code/message.
    const error = payload?.error;
    throw new ApiError(
      response.status,
      error?.code ?? 'HTTP_ERROR',
      error?.message ?? `Request failed with status ${response.status}`,
      error?.requestId,
    );
  }
  return payload;
}
