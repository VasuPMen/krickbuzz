import { Link, Outlet } from 'react-router-dom';

/** Public application shell. Role-specific dashboards get their own layouts in Phase 10. */
export default function AppShell() {
  return (
    <div className="app-shell">
      <header className="app-header">
        <Link to="/" className="brand">Krikbuzz Live</Link>
        <nav aria-label="Primary">
          <Link to="/">Home</Link>
        </nav>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  );
}
