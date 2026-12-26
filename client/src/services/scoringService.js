import { apiRequest } from './apiClient.js';

const get = (path, signal) => apiRequest(`/scoring${path}`, { auth: true, signal });
const inningsPath = (matchId, inningsId) => `/matches/${matchId}/innings/${inningsId}`;

export const scoringService = {
  matches: (signal) => get('/matches', signal),
  match: (matchId, signal) => get(`/matches/${matchId}`, signal),
  history: (matchId, inningsId, signal) => get(`${inningsPath(matchId, inningsId)}/history`, signal),
  /** Sends one prepared command: { path, body }. */
  send: ({ path, body }) => apiRequest(`/scoring${path}`, { method: 'POST', auth: true, body }),
};

/** Where each command goes. The caller adds the body. */
export const commandPath = {
  startInnings: (matchId) => `/matches/${matchId}/innings`,
  delivery: (matchId, inningsId) => `${inningsPath(matchId, inningsId)}/deliveries`,
  correction: (matchId, inningsId) => `${inningsPath(matchId, inningsId)}/corrections`,
  completeInnings: (matchId, inningsId) => `${inningsPath(matchId, inningsId)}/complete`,
  completeMatch: (matchId) => `/matches/${matchId}/complete`,
  endEarly: (matchId) => `/matches/${matchId}/end-early`,
};
