import { Link, Outlet } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore.js';

/** Public application shell. Role-specific dashboards get their own layouts in Phase 10. */
export default function AppShell() {
  const status = useAuthStore((state) => state.status);

  return (
    <div className="app-shell">
      <header className="app-header">
        <Link to="/" className="brand">Krikbuzz Live</Link>
        <nav aria-label="Primary">
          <Link to="/">Home</Link>
          {status === 'authenticated' ? (
            <Link to="/account">Account</Link>
          ) : (
            <>
              <Link to="/login">Sign in</Link>
              <Link to="/register">Register</Link>
            </>
          )}
        </nav>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  );
}
