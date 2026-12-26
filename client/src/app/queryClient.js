import { QueryClient } from '@tanstack/react-query';
import { useAuthStore } from '../stores/authStore.js';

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

// Data loaded for one account must not be shown to the next one signed in on this browser.
useAuthStore.subscribe((state, previous) => {
  if (previous.user && previous.user.id !== state.user?.id) queryClient.clear();
});
