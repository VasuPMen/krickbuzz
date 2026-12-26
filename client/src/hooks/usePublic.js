import { useQuery } from '@tanstack/react-query';
import { publicService } from '../services/publicService.js';

/** Lists that show live scores refresh by themselves while the page is visible. */
const LIVE_LIST_MS = 15_000;
// A missing page will still be missing on a second try.
const retry = (count, error) => count < 1 && !(error.status >= 400 && error.status < 500);

export const useHome = () => useQuery({ queryKey: ['public', 'home'], queryFn: ({ signal }) => publicService.home(signal), refetchInterval: LIVE_LIST_MS, retry });
export const usePublicList = (resource, params) => useQuery({
  queryKey: ['public', resource, 'list', params], queryFn: ({ signal }) => publicService.list(resource, params, signal),
  placeholderData: (previous) => previous, refetchInterval: resource === 'matches' ? LIVE_LIST_MS : false, retry,
});
export const usePublicItem = (resource, id) => useQuery({
  queryKey: ['public', resource, id], queryFn: ({ signal }) => publicService.one(resource, id, signal), staleTime: resource === 'matches' ? 0 : 30_000, retry,
});
/** Analytics for one path, such as teams/:id/analytics. `version` reloads it when a live score changes. */
export const useAnalytics = (path, params = {}, { enabled = true, version = 0 } = {}) => useQuery({
  queryKey: ['public', 'analytics', path, params, version], queryFn: ({ signal }) => publicService.path(path, params, signal), enabled, retry, placeholderData: (previous) => previous,
});
export const usePointsTable = (id) => useQuery({ queryKey: ['public', 'points-table', id], queryFn: ({ signal }) => publicService.pointsTable(id, signal), retry });
