import { Link, Outlet } from 'react-router-dom';
import { HOME, WORKSPACE } from '../routes/homes.js';
import { useAuthStore } from '../stores/authStore.js';

/** Frame around every page. Each role's workspace adds its own layout inside it. */
export default function AppShell() {
  const status = useAuthStore((state) => state.status);
  const role = useAuthStore((state) => state.user?.role);

  return (
    <div className="app-shell">
      <header className="app-header">
        <Link to="/" className="brand">Krikbuzz Live</Link>
        <nav aria-label="Primary">
          <Link to="/">Home</Link>
          <Link to="/matches">Matches</Link>
          <Link to="/tournaments">Tournaments</Link>
          <Link to="/teams">Teams</Link>
          <Link to="/players">Players</Link>
          <Link to="/statistics">Statistics</Link>
          <Link to="/ask-ai">Ask AI</Link>
          {role && <Link to={HOME[role]}>{WORKSPACE[role]}</Link>}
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
