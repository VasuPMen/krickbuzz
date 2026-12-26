import { Link } from 'react-router-dom';
import { useAssignedMatches } from '../../hooks/useScoring.js';
import { Async, Stats } from '../../components/dashboard/ui.jsx';
import { formatTime } from '../../components/public/shared.jsx';
import styles from '../../components/dashboard/dashboard.module.css';

const MatchLinks = ({ items, empty, action }) => (items.length === 0 ? <p className={styles.empty}>{empty}</p> : (
  <ul className={styles.cards}>{items.map((m) => <li key={m.id} className={styles.card}><Link to={`/scoring/matches/${m.id}`}><strong>{action}: {m.teamA.name} v {m.teamB.name}</strong></Link><p className={styles.meta}>{m.tournament.name} · {formatTime(m.scheduledStart)}{m.status === 'SCHEDULED' ? ' · the Admin is still preparing it' : ''}</p></li>)}</ul>
));
export function ScoringOverview() {
  return (
    <div className={styles.scope}>
      <h1>Scoring box</h1>
      <Async query={useAssignedMatches()}>
        {({ items }) => {
          const by = (...status) => items.filter((m) => status.includes(m.status));
          return <><MatchLinks items={by('LIVE', 'INNINGS_BREAK')} action="Continue scoring" empty="You are not scoring a match right now." /><h2>Ready to start</h2><MatchLinks items={by('READY')} action="Start" empty="No match is ready to start." /><Stats items={[['Being prepared', by('SCHEDULED').length], ['Finished', by('COMPLETED', 'NO_RESULT', 'ABANDONED').length]]} /></>;
        }}
      </Async>
    </div>
  );
}
export function UpcomingAssigned() {
  return <div className={styles.scope}><h1>Upcoming matches</h1><Async query={useAssignedMatches()}>{({ items }) => <MatchLinks items={items.filter((m) => m.status === 'SCHEDULED' || m.status === 'READY')} action="Open" empty="No upcoming match is assigned to you." />}</Async></div>;
}
