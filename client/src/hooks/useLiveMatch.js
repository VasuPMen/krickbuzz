import { useEffect, useRef, useState } from 'react';
import { refreshAccessToken } from '../services/apiClient.js';
import { createLiveClient } from '../services/liveClient.js';
import { useAuthStore } from '../stores/authStore.js';

/** Live scores connect straight to the API, because Vercel does not pass WebSockets on. Empty in development. */
const LIVE_URL = import.meta.env.VITE_LIVE_URL || window.location.origin;

/** One connection per tab for the public pages and one for signed-in screens, each shared by every match on screen. */
const clients = {};
const liveClient = (guest) => {
  clients[guest] ??= createLiveClient({
    guest, url: `${LIVE_URL.replace(/^http/, 'ws')}/api/live`,
    getToken: () => useAuthStore.getState().accessToken, refresh: refreshAccessToken,
  });
  return clients[guest];
};

/** Watches a match. `onUpdate` gets { sequence, state } for each change. Returns whether live updates are connected. */
export function useLiveMatch(matchId, onUpdate, { guest = false } = {}) {
  const [connected, setConnected] = useState(false);
  const latest = useRef(onUpdate);
  useEffect(() => { latest.current = onUpdate; });
  useEffect(() => liveClient(guest).watch(matchId, (update) => {
    setConnected(update.connected);
    if (update.sequence !== undefined) latest.current(update);
  }), [matchId, guest]);
  return connected;
}
