import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { apiRequest, refreshAccessToken } from './apiClient.js';
import { useAuthStore } from '../stores/authStore.js';

/** Answers for /auth/refresh, one per call. Every other request needs the new token. */
let answers;
const reply = (status, body) => new Response(JSON.stringify(body), { status });
const signedIn = () => useAuthStore.getState().status === 'authenticated';

beforeEach(() => {
  useAuthStore.getState().setSession({ user: { id: 'u' }, accessToken: 'old' });
  globalThis.fetch = async (url, { headers }) => {
    if (url.endsWith('/auth/refresh')) { const next = answers.shift(); if (next instanceof Error) throw next; return next; }
    return headers.Authorization === 'Bearer new' ? reply(200, { fine: true }) : reply(401, { error: { code: 'UNAUTHENTICATED', message: 'expired' } });
  };
});

test('an expired token is renewed and the request repeated', async () => {
  answers = [reply(200, { user: { id: 'u' }, accessToken: 'new' })];
  assert.deepEqual(await apiRequest('/x', { auth: true }), { fine: true });
});

test('a server that is away does not sign the user out', async () => {
  for (const problem of [reply(503, { error: { code: 'DATABASE_UNAVAILABLE', message: 'away' } }), reply(500, 'proxy page'), reply(429, { error: { code: 'RATE_LIMITED', message: 'slow' } }), new TypeError('network')]) {
    answers = [problem];
    await assert.rejects(apiRequest('/x', { auth: true }), (error) => error.status !== 401);
    assert.equal(signedIn(), true);
  }
  answers = [reply(200, { user: { id: 'u' }, accessToken: 'new' })];
  assert.deepEqual(await apiRequest('/x', { auth: true }), { fine: true });
});

test('a refused session signs the user out', async () => {
  answers = [reply(401, { error: { code: 'SESSION_REVOKED', message: 'ended' } })];
  assert.equal(await refreshAccessToken(), null);
  assert.equal(signedIn(), false);
});
