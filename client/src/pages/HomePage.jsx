import { useHealth } from '../hooks/useHealth.js';

const STATUS_LABEL = {
  up: 'Connected',
  down: 'Unreachable',
  not_configured: 'Not configured',
};

function CheckRow({ name, check }) {
  const state = check?.status ?? 'unknown';
  return (
    <li>
      <span>{name}</span>
      <span className={`status status-${state}`}>{STATUS_LABEL[state] ?? 'Unknown'}</span>
    </li>
  );
}

/** Phase 1 home page: shows real backend readiness. Cricket content arrives in Phase 9. */
export default function HomePage() {
  const health = useHealth();

  return (
    <section>
      <h1>Krikbuzz Live</h1>
      <p>International T20I and ODI cricket platform. Foundation build in progress.</p>

      <h2>Platform status</h2>
      {health.isPending && <p role="status">Checking backend...</p>}
      {health.isError && <p role="alert">Backend is not reachable.</p>}
      {health.data && (
        <>
          <p>Overall: <strong>{health.data.status}</strong></p>
          <ul className="health-list">
            <CheckRow name="Database" check={health.data.checks?.database} />
            <CheckRow name="Redis" check={health.data.checks?.redis} />
          </ul>
        </>
      )}
    </section>
  );
}
