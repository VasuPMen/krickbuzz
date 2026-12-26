import { useEffect, useRef, useState } from 'react';
import { API_BASE_URL, refreshAccessToken } from '../services/apiClient.js';
import { createLiveClient } from '../services/liveClient.js';
import { useAuthStore } from '../stores/authStore.js';

/** One connection per tab, shared by every match on screen. */
let client = null;
const liveClient = () => {
  client ??= createLiveClient({
    url: `${(API_BASE_URL || window.location.origin).replace(/^http/, 'ws')}/api/live`,
    getToken: () => useAuthStore.getState().accessToken, refresh: refreshAccessToken,
  });
  return client;
};

/** Watches a match. `onUpdate` gets { sequence, state } for each change. Returns whether live updates are connected. */
export function useLiveMatch(matchId, onUpdate) {
  const [connected, setConnected] = useState(false);
  const latest = useRef(onUpdate);
  useEffect(() => { latest.current = onUpdate; });
  useEffect(() => liveClient().watch(matchId, (update) => {
    setConnected(update.connected);
    if (update.sequence !== undefined) latest.current(update);
  }), [matchId]);
  return connected;
}
