import { QueryClient } from '@tanstack/react-query';

/** Shared TanStack Query client. Server state lives here, not in Zustand. */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
});
