import { Link } from 'react-router-dom';
import { useAssignedMatches } from '../../hooks/useScoring.js';
import { operatorStatus } from '../../components/scoring/ScoreHeader.jsx';
import styles from '../../components/scoring/scoring.module.css';

const GROUPS = [
  ['Live now', ['LIVE', 'INNINGS_BREAK']], ['Ready to start', ['READY']], ['Upcoming', ['SCHEDULED']],
  ['Finished', ['COMPLETED', 'NO_RESULT', 'ABANDONED', 'CANCELLED']],
];
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function AssignedMatchesPage() {
  const matches = useAssignedMatches();
  return (
    <section>
      <h1>Your matches</h1>
      {matches.isPending && <p role="status">Loading your matches...</p>}
      {matches.isError && <p role="alert">Your matches could not be loaded. {matches.error.message}</p>}
      {matches.data?.items.length === 0 && <p>No match is assigned to you yet. Your Admin assigns matches.</p>}
      {matches.data && GROUPS.map(([title, statuses]) => {
        const items = matches.data.items.filter((m) => statuses.includes(m.status));
        return items.length > 0 && (
          <section key={title}>
            <h2>{title}</h2>
            <ul className={styles.matches}>
              {items.map((m) => (
                <li key={m.id}>
                  <Link to={`/scoring/matches/${m.id}`}><strong>{m.teamA.name} v {m.teamB.name}</strong></Link>
                  <span>{m.format} · {m.tournament.name} · {m.venue.name} · {time.format(new Date(m.scheduledStart))}</span>
                  <span>{m.resultSummary ?? (m.innings.map((i) => `${(i.battingTeamId === m.teamA.id ? m.teamA : m.teamB).name} ${i.scorecard?.totalRuns ?? 0}/${i.scorecard?.wickets ?? 0}`).join(', ') || operatorStatus(m.status))}</span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </section>
  );
}
