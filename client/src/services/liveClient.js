/** The server asks for a fresh sign-in with this close code. */
const CLOSE_UNAUTHENTICATED = 4401;

/**
 * Live match updates over WebSocket. It reconnects by itself, signs in again, and continues each match from the last
 * sequence it processed. Events are applied strictly in order: a duplicate is ignored, and after a gap it asks the server to
 * replay from the last good one. Scores are only passed on, never worked out here.
 *
 * A guest connection needs no account and can only watch. Otherwise getToken returns the current access token; refresh gets a new one, or null when the user has to sign in.
 */
export function createLiveClient({ url, guest = false, getToken = () => null, refresh = async () => null, WebSocketClass = globalThis.WebSocket, wait = (fn, ms) => setTimeout(fn, ms), random = Math.random }) {
  const matches = new Map(); // matchId -> { last, listeners }
  let socket = null;
  let ready = false;
  let failures = 0;
  let timer = null;

  const subscribe = (matchId) => { if (ready) socket.send(JSON.stringify({ type: 'subscribe', matchId, lastSequence: matches.get(matchId).last })); };
  const tell = (match, update) => match.listeners.forEach((listener) => listener(update));
  const tellAll = (connected) => matches.forEach((match) => tell(match, { connected }));

  function open(token = getToken()) {
    clearTimeout(timer);
    if (socket || matches.size === 0) return;
    const current = new WebSocketClass(url);
    socket = current;
    current.onopen = () => current.send(JSON.stringify(guest ? { type: 'guest' } : { type: 'auth', token: token ?? 'none' }));
    current.onmessage = ({ data }) => { if (socket === current) receive(JSON.parse(data)); };
    current.onclose = ({ code }) => { if (socket === current) closed(code); };
  }

  function closed(code) {
    socket = null;
    ready = false;
    if (matches.size === 0) return;
    tellAll(false);
    // Longer pauses after repeated failures, spread out so that everyone does not return at the same moment.
    const delay = Math.min(1000 * 2 ** failures, 30_000) * (0.5 + random() / 2);
    failures += 1;
    timer = wait(async () => {
      if (code !== CLOSE_UNAUTHENTICATED) return open();
      let token;
      try {
        token = await refresh();
      } catch {
        // The server could not answer. Keep trying: only a refusal means the user has to sign in.
        return socket ? undefined : closed(code);
      }
      return token ? open(token) : undefined;
    }, delay);
  }

  function receive(message) {
    if (message.type === 'authenticated') {
      ready = true;
      failures = 0;
      matches.forEach((_, matchId) => subscribe(matchId));
      return;
    }
    const matchId = message.event?.matchId ?? message.matchId;
    const match = matches.get(matchId);
    if (!match) return;
    if (message.type === 'subscribed') {
      match.last = message.sequence;
      tell(match, { connected: true, sequence: message.sequence, state: message.state });
    } else if (message.type === 'event') {
      const { sequence, payload } = message.event;
      if (match.last !== null && sequence <= match.last) return;
      if (match.last !== null && sequence > match.last + 1) { subscribe(matchId); return; }
      match.last = sequence;
      tell(match, { connected: true, sequence, state: payload.state, event: message.event });
    } else if (message.type === 'error') tell(match, { connected: false, error: message.code });
  }

  return {
    /** Calls `listener` with { connected, sequence, state, event }. Returns a function that stops watching. */
    watch(matchId, listener) {
      let match = matches.get(matchId);
      if (!match) matches.set(matchId, match = { last: null, listeners: new Set() });
      match.listeners.add(listener);
      if (match.listeners.size === 1) subscribe(matchId);
      open();
      return () => {
        match.listeners.delete(listener);
        if (match.listeners.size > 0 || matches.get(matchId) !== match) return;
        matches.delete(matchId);
        if (ready) socket.send(JSON.stringify({ type: 'unsubscribe', matchId }));
        if (matches.size === 0) { clearTimeout(timer); const old = socket; socket = null; ready = false; failures = 0; old?.close(); }
      };
    },
  };
}
