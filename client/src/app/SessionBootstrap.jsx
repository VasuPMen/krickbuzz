import { useEffect } from 'react';
import { authService } from '../services/authService.js';
import { useAuthStore } from '../stores/authStore.js';

/** Runs once on load: restores the session from the refresh cookie, if one exists. */
export default function SessionBootstrap({ children }) {
  const status = useAuthStore((state) => state.status);

  useEffect(() => {
    if (status === 'unknown') {
      authService.restoreSession();
    }
  }, [status]);

  if (status === 'unknown') {
    return <p role="status" className="session-loading">Loading session...</p>;
  }
  return children;
}
