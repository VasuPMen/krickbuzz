import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../services/apiClient.js';

/**
 * Readiness data from /api/health. A 503 (degraded) response is a valid answer,
 * so it is surfaced as data rather than an error.
 */
export function useHealth() {
  return useQuery({
    queryKey: ['health'],
    queryFn: async ({ signal }) => {
      try {
        return await apiRequest('/health', { signal });
      } catch (error) {
        if (error.status === 503) {
          return { status: 'degraded', checks: {} };
        }
        throw error;
      }
    },
    refetchInterval: 30_000,
  });
}
