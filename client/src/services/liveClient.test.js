import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveClient } from './liveClient.js';

function setup({ refresh = async () => 'token-2', guest } = {}) {
  const sockets = [];
  const timers = [];
  class FakeSocket {
    constructor() { this.sent = []; sockets.push(this); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; }
    say(message) { this.onmessage({ data: JSON.stringify(message) }); }
  }
  const client = createLiveClient({ url: 'ws://x', guest, getToken: () => 'token-1', refresh, WebSocketClass: FakeSocket, wait: (fn) => { timers.push(fn); return timers.length; }, random: () => 0 });
  const signIn = () => { const s = sockets.at(-1); s.onopen(); s.say({ type: 'authenticated' }); return s; };
  return { client, sockets, timers, signIn };
}
const event = (sequence, matchId = 'm') => ({ type: 'event', event: { matchId, sequence, payload: { state: { total: sequence } } } });

test('events are applied once and in order, and a gap asks for a replay from the last good one', () => {
  const { client, signIn } = setup();
  const seen = [];
  client.watch('m', (u) => u.sequence && seen.push(u.sequence));
  const s = signIn();
  assert.deepEqual(s.sent, [{ type: 'auth', token: 'token-1' }, { type: 'subscribe', matchId: 'm', lastSequence: null }]);
  s.say({ type: 'subscribed', matchId: 'm', sequence: 3, state: {} });
  for (const n of [4, 4, 2, 7]) s.say(event(n));
  s.say(event(5, 'other'));
  assert.deepEqual(seen, [3, 4]);
  assert.deepEqual(s.sent.at(-1), { type: 'subscribe', matchId: 'm', lastSequence: 4 });
});

test('after a lost connection it signs in again and continues from the last sequence', async () => {
  const { client, sockets, timers, signIn } = setup();
  const states = [];
  client.watch('m', (u) => states.push(u.connected));
  signIn().say({ type: 'subscribed', matchId: 'm', sequence: 9, state: {} });
  sockets[0].onclose({ code: 1006 });
  await timers.pop()();
  assert.deepEqual(signIn().sent.at(-1), { type: 'subscribe', matchId: 'm', lastSequence: 9 });
  assert.deepEqual(states, [true, false]);
  // An expired sign-in is refreshed first.
  sockets[1].onclose({ code: 4401 });
  await timers.pop()();
  sockets[2].onopen();
  assert.deepEqual(sockets[2].sent, [{ type: 'auth', token: 'token-2' }]);
});

test('it keeps trying while the server cannot renew the sign-in', async () => {
  let away = true;
  const { client, sockets, timers, signIn } = setup({ refresh: async () => { if (away) throw new Error('503'); return 'token-2'; } });
  client.watch('m', () => {});
  signIn();
  sockets[0].onclose({ code: 4401 });
  await timers.pop()();
  assert.equal(sockets.length, 1);
  away = false;
  await timers.pop()();
  sockets[1].onopen();
  assert.deepEqual(sockets[1].sent, [{ type: 'auth', token: 'token-2' }]);
});

test('a guest joins without a token', () => {
  const { client, signIn } = setup({ guest: true });
  client.watch('m', () => {});
  assert.deepEqual(signIn().sent, [{ type: 'guest' }, { type: 'subscribe', matchId: 'm', lastSequence: null }]);
});

test('it stops when the user has to sign in, and closes when nobody watches', async () => {
  const { client, sockets, timers, signIn } = setup({ refresh: async () => null });
  const stop = client.watch('m', () => {});
  signIn();
  sockets[0].onclose({ code: 4401 });
  await timers.pop()();
  assert.equal(sockets.length, 1);
  stop();
  const other = client.watch('n', () => {});
  signIn();
  other();
  assert.equal(sockets[1].closed, true);
  sockets[1].onclose({ code: 1000 });
  assert.equal(timers.length, 0);
});
