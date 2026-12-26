import { useCallback, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { apiRequest } from '../services/apiClient.js';

const retry = (count, error) => count < 1 && !(error.status >= 400 && error.status < 500);

/** Adds the parameters that have a value to a path. */
export function withParams(path, params) {
  const text = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== undefined && v !== null)).toString();
  return text ? `${path}?${text}` : path;
}

/** Signed-in data from one path. */
export const useApi = (path, { every = false, enabled = true } = {}) => useQuery({
  queryKey: ['api', path], queryFn: ({ signal }) => apiRequest(path, { auth: true, signal }), refetchInterval: every, enabled, retry,
  staleTime: 5000, placeholderData: (previous) => previous,
});

/** What to tell the person about a failed request. */
export function errorText(error) {
  if (!error.status) return 'The connection was lost. Check whether the change was saved before trying again.';
  if (error.code === 'VALIDATION_ERROR' && error.details) return error.details.map((d) => `${d.path || 'input'}: ${d.message}`).join('; ');
  return error.message;
}

/** Sends a change, then reloads everything on screen. Resolves to the saved data, or null when it failed. */
export function useAction() {
  const queryClient = useQueryClient();
  const [state, setState] = useState({ busy: false, error: null, done: null });
  const run = useCallback(async (method, path, body, done = 'Saved.') => {
    setState({ busy: true, error: null, done: null });
    try {
      const saved = await apiRequest(path, { method, body, auth: true });
      await queryClient.invalidateQueries({ queryKey: ['api'] });
      setState({ busy: false, error: null, done });
      return saved ?? {};
    } catch (error) {
      await queryClient.invalidateQueries({ queryKey: ['api'] });
      setState({ busy: false, error: errorText(error), done: null });
      return null;
    }
  }, [queryClient]);
  return { ...state, run };
}
