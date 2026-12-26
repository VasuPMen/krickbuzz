import { apiRequest } from './apiClient.js';

const query = (params) => {
  const text = new URLSearchParams(Object.entries(params).filter(([, value]) => value)).toString();
  return text ? `?${text}` : '';
};
/** Public cricket data. No sign-in is needed, so no token is sent. */
export const publicService = {
  home: (signal) => apiRequest('/public/home', { signal }),
  list: (resource, params, signal) => apiRequest(`/public/${resource}${query(params)}`, { signal }),
  one: (resource, id, signal) => apiRequest(`/public/${resource}/${encodeURIComponent(id)}`, { signal }),
  pointsTable: (id, signal) => apiRequest(`/public/tournaments/${encodeURIComponent(id)}/points-table`, { signal }),
};
