import { WebSocketServer } from 'ws';
import { z } from 'zod';
import { canWatchMatch } from '../security/policies.js';

export const LIVE_PATH = '/api/live';
/** Close code for "sign in again": the client refreshes its session and reconnects. */
export const CLOSE_UNAUTHENTICATED = 4401;
const LIMITS = { guests: 5000, subscriptions: 20, messages: 40, windowMs: 10_000, bufferedBytes: 1_000_000 };

const id = z.string().min(1).max(64);
const messageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('auth'), token: z.string().min(1).max(3000) }),
  z.strictObject({ type: z.literal('guest') }),
  z.strictObject({ type: z.literal('subscribe'), matchId: id, lastSequence: z.number().int().min(0).nullish() }),
  z.strictObject({ type: z.literal('unsubscribe'), matchId: id }),
]);

/**
 * Native WebSocket endpoint. Visitors watch as guests: the public site shows every match to everyone, so a guest needs no
 * account and holds no role. Signed-in connections keep their role's limits. The access token comes in the first message, never in the URL, where it would end up in logs.
 * The account and session are checked against the database at sign-in and again on every heartbeat, so a suspended or
 * signed-out user is disconnected. Viewers can only read: nothing sent here can change a score.
 */
export function createSocketServer({ server, auth, prisma, hub, allowedOrigin, logger, heartbeatMs = 30_000, authTimeoutMs = 5000 }) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const connections = new Set();

  const onUpgrade = (req, socket, head) => {
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    socket.on('error', () => {});
    if (new URL(req.url, 'http://localhost').pathname !== LIVE_PATH) return refuse('404 Not Found');
    // Browsers always send Origin. Another website must not be able to open a connection from a visitor's browser.
    if (req.headers.origin && req.headers.origin !== allowedOrigin) return refuse('403 Forbidden');
    return sockets.handleUpgrade(req, socket, head, accept);
  };
  server.on('upgrade', onUpgrade);

  async function resolveUser(token) {
    let claims;
    try {
      claims = auth.tokens.verifyAccessToken(token);
    } catch {
      return null;
    }
    const user = await auth.service.resolveAccess({ userId: claims.sub, sessionId: claims.sid });
    return user && { id: user.id, role: user.role, claims };
  }

  function accept(ws) {
    const connection = { ws, user: null, guest: false, alive: true, matches: new Set(), recent: [], queue: Promise.resolve() };
    connections.add(connection);
    connection.send = (message) => {
      if (ws.readyState !== ws.OPEN) return;
      // A viewer too slow to keep up is dropped. It reconnects and catches up from the log.
      if (ws.bufferedAmount > LIMITS.bufferedBytes) { ws.terminate(); return; }
      ws.send(JSON.stringify(message));
    };
    connection.isOpen = () => ws.readyState === ws.OPEN;
    const signInTimer = setTimeout(() => { if (!connection.user && !connection.guest) ws.close(CLOSE_UNAUTHENTICATED, 'sign in first'); }, authTimeoutMs);

    ws.on('pong', () => { connection.alive = true; });
    ws.on('error', (error) => logger?.info({ scope: 'live', code: error.code }, 'live connection error'));
    ws.on('close', () => {
      clearTimeout(signInTimer);
      connections.delete(connection);
      for (const matchId of connection.matches) hub.unsubscribe(connection, matchId);
    });
    ws.on('message', (data, isBinary) => {
      const time = Date.now();
      connection.recent = connection.recent.filter((t) => time - t < LIMITS.windowMs);
      connection.recent.push(time);
      if (connection.recent.length > LIMITS.messages) return ws.close(1008, 'too many messages');
      // One message at a time, so "subscribe" sent right after "auth" waits for it.
      connection.queue = connection.queue.then(() => handle(connection, data, isBinary)).catch((error) => {
        logger?.warn({ scope: 'live', errorName: error.name, code: error.code }, 'live message failed');
        connection.send({ type: 'error', code: 'TEMPORARILY_UNAVAILABLE', message: 'Please try again shortly.' });
      });
      return undefined;
    });
  }

  function parse(data, isBinary) {
    if (isBinary) return null;
    try {
      return messageSchema.parse(JSON.parse(data.toString()));
    } catch {
      return null;
    }
  }

  async function handle(connection, data, isBinary) {
    const message = parse(data, isBinary);
    const { matchId } = message ?? {};
    const fail = (code, text) => connection.send({ type: 'error', code, message: text, ...(matchId ? { matchId } : {}) });
    if (!message) return fail('INVALID_MESSAGE', 'The message was not understood');
    if (message.type === 'guest') {
      if (connection.user) return fail('INVALID_MESSAGE', 'This connection is already signed in');
      if ([...connections].filter((c) => c.guest).length >= LIMITS.guests) return connection.ws.close(1013, 'try again later');
      connection.guest = true;
      return connection.send({ type: 'authenticated' });
    }
    if (message.type === 'auth') {
      if (connection.guest) return fail('INVALID_MESSAGE', 'Open a new connection to sign in');
      const user = await resolveUser(message.token);
      if (!user || (connection.user && connection.user.id !== user.id)) return connection.ws.close(CLOSE_UNAUTHENTICATED, 'sign in again');
      connection.user = user;
      return connection.send({ type: 'authenticated' });
    }
    if (!connection.user && !connection.guest) return connection.ws.close(CLOSE_UNAUTHENTICATED, 'sign in first');
    if (message.type === 'unsubscribe') {
      connection.matches.delete(matchId);
      await hub.unsubscribe(connection, matchId);
      return connection.send({ type: 'unsubscribed', matchId });
    }
    if (!connection.matches.has(matchId) && connection.matches.size >= LIMITS.subscriptions) return fail('TOO_MANY_SUBSCRIPTIONS', 'Stop watching another match first');
    const match = await prisma.match.findUnique({
      where: { id: matchId }, select: { createdById: true, assignments: { where: { active: true }, select: { operatorId: true } } },
    });
    // The same answer for a missing match and a forbidden one.
    if (!match || !(connection.guest || canWatchMatch(connection.user, { createdById: match.createdById, operatorId: match.assignments[0]?.operatorId }))) {
      return fail('FORBIDDEN', 'You cannot watch this match');
    }
    connection.matches.add(matchId);
    await hub.subscribe(connection, matchId, message.lastSequence ?? null);
    // Closed while subscribing: the close handler may have run too early to remove it.
    if (!connection.isOpen()) await hub.unsubscribe(connection, matchId);
    return undefined;
  }

  /** Drops connections that stopped answering, and those whose token expired or whose session ended. */
  async function heartbeat() {
    await Promise.all([...connections].map(async (connection) => {
      const { ws, user } = connection;
      if (!connection.alive) return ws.terminate();
      connection.alive = false;
      ws.ping();
      if (!user) return undefined;
      if (user.claims.exp * 1000 <= Date.now()) return ws.close(CLOSE_UNAUTHENTICATED, 'sign in again');
      try {
        const live = await auth.service.resolveAccess({ userId: user.claims.sub, sessionId: user.claims.sid });
        if (!live || live.role !== user.role) ws.close(CLOSE_UNAUTHENTICATED, 'sign in again');
      } catch {
        // The database is unreachable: keep the connection and check again next time.
      }
      return undefined;
    }));
  }
  const timer = setInterval(heartbeat, heartbeatMs);
  timer.unref?.();

  return {
    heartbeat,
    connectionCount: () => connections.size,
    stop() {
      clearInterval(timer);
      server.off('upgrade', onUpgrade);
      for (const { ws } of connections) ws.close(1001, 'server restarting');
      setTimeout(() => { for (const { ws } of connections) ws.terminate(); }, 1000).unref?.();
    },
  };
}
