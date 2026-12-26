import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useApi, useAction, withParams } from '../../hooks/useApi.js';
import { useLiveMatch } from '../../hooks/useLiveMatch.js';
import { formatTime, publicStatus } from '../public/shared.jsx';
import { Async, Outcome, Pages, SimpleForm, useFilters } from './ui.jsx';
import styles from './dashboard.module.css';

export const MATCH_STATUS = { SCHEDULED: 'Scheduled', READY: 'Ready', LIVE: 'Live', INNINGS_BREAK: 'Innings break', COMPLETED: 'Completed', NO_RESULT: 'No result', ABANDONED: 'Abandoned', CANCELLED: 'Cancelled' };
export const TOURNAMENT_STATUS = { UPCOMING: 'Upcoming', ACTIVE: 'Active', COMPLETED: 'Completed', INACTIVE: 'Inactive' };
const storedScore = (match) => match.innings.map((i) => `${(i.battingTeamId === match.teamA.id ? match.teamA : match.teamB).name} ${i.scorecard?.totalRuns ?? 0}/${i.scorecard?.wickets ?? 0}`).join(', ');

/** One live match, kept up to date over WebSocket with the viewer's own permissions. */
function LiveCard({ match }) {
  const [state, setState] = useState(null);
  const connected = useLiveMatch(match.id, (update) => setState(update.state));
  const innings = state?.innings.at(-1);
  const team = innings && (innings.battingTeamId === match.teamA.id ? match.teamA : match.teamB).name;
  return (
    <li className={styles.card}>
      <Link to={`/matches/${match.id}`}><strong>{match.teamA.name} v {match.teamB.name}</strong></Link>
      <p className={styles.big} data-testid="live-score">{innings ? `${team} ${innings.total}/${innings.wickets} (${innings.overs})` : storedScore(match) || 'No ball bowled yet'}</p>
      <p className={styles.meta}>{publicStatus(state?.status ?? match.status)} · {connected ? 'updating live' : 'connecting'} · Operator: {match.operator?.displayName ?? 'none'}</p>
    </li>
  );
}

export function LiveMonitor({ path }) {
  const live = useApi(withParams(path, { status: 'LIVE', pageSize: 20 }), { every: 15_000 });
  const waiting = useApi(withParams(path, { status: 'INNINGS_BREAK', pageSize: 20 }), { every: 15_000 });
  return <Async query={live}>{(a) => <Async query={waiting}>{(b) => (a.items.length + b.items.length === 0 ? <p className={styles.empty}>No match is live right now.</p> : <ul className={styles.cards}>{[...a.items, ...b.items].map((m) => <LiveCard key={m.id} match={m} />)}</ul>)}</Async>}</Async>;
}

export const matchColumns = (link) => [
  ['Match', (m) => <Link to={link(m)}>{m.teamA.name} v {m.teamB.name}</Link>], ['Tournament', (m) => m.tournament.name], ['Start', (m) => formatTime(m.scheduledStart)],
  ['Status', (m) => MATCH_STATUS[m.status]], ['Operator', (m) => m.operator?.displayName ?? 'Not assigned'], ['Score', (m) => m.resultSummary ?? (storedScore(m) || '–')],
];

export function NotificationsPage() {
  const [filters, set] = useFilters([]);
  const list = useApi(withParams('/me/notifications', { page: filters.page, pageSize: 15 }), { every: 60_000 });
  const action = useAction();
  return (
    <section>
      <h1>Notifications</h1>
      <Outcome action={action} />
      <Async query={list}>
        {(data) => (data.total === 0 ? <p className={styles.empty}>You have no notifications.</p> : (
          <>
            <button type="button" disabled={action.busy || data.unread === 0} onClick={() => action.run('POST', '/me/notifications/read-all', undefined, 'All marked as read.')}>Mark all as read ({data.unread})</button>
            <ul className={styles.list}>
              {data.items.map((n) => (
                <li key={n.id} className={n.readAt ? styles.read : undefined}>
                  <strong>{n.matchId ? <Link to={`/matches/${n.matchId}`} onClick={() => { if (!n.readAt) action.run('POST', `/me/notifications/${n.id}/read`); }}>{n.title}</Link> : n.title}</strong><span>{n.body}</span><small>{formatTime(n.createdAt)}</small>
                  {!n.readAt && <button type="button" disabled={action.busy} onClick={() => action.run('POST', `/me/notifications/${n.id}/read`, undefined, 'Marked as read.')}>Mark as read</button>}
                </li>
              ))}
            </ul>
            <Pages data={data} set={set} />
          </>
        ))}
      </Async>
    </section>
  );
}

export function ProfilePage() {
  const profile = useApi('/me/profile');
  const action = useAction();
  return (
    <section>
      <h1>Profile</h1>
      <Async query={profile}>
        {(p) => (
          <>
            <p>{p.email}</p>
            <SimpleForm key={p.displayName} initial={{ displayName: p.displayName }} submit="Save name" busy={action.busy} fields={[{ name: 'displayName', label: 'Display name', required: true, minLength: 2, maxLength: 60 }]} onSubmit={(input) => action.run('PATCH', '/me/profile', input)} />
          </>
        )}
      </Async>
      <Outcome action={action} />
    </section>
  );
}
