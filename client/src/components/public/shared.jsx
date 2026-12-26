import { Link } from 'react-router-dom';
import styles from './public.module.css';

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
export const formatTime = (value) => dateTime.format(new Date(value));
export const formatDates = (from, to) => `${day.format(new Date(from))} to ${day.format(new Date(to))}`;
const STATUS = { LIVE: 'Live', INNINGS_BREAK: 'Innings break', COMPLETED: 'Completed', NO_RESULT: 'No result', ABANDONED: 'Abandoned', CANCELLED: 'Cancelled' };
export const publicStatus = (status) => STATUS[status] ?? 'Upcoming';
export const roleText = (role) => ({ BATTER: 'Batter', BOWLER: 'Bowler', ALL_ROUNDER: 'All-rounder', WICKET_KEEPER: 'Wicket-keeper' })[role] ?? role;
const overs = (balls) => `${Math.floor(balls / 6)}.${balls % 6}`;

/** Shows loading, not-found and error states, then the data. Old data stays on screen if a refresh fails. */
export function Loaded({ query, what, children }) {
  if (query.data) return children(query.data);
  if (query.isPending) return <p role="status">Loading...</p>;
  if (query.error.status === 404) return <section><h1>{what} not found</h1><p>It may have been removed, or the link is wrong.</p><Link to="/">Back to home</Link></section>;
  return <div role="alert"><p>This could not be loaded. {query.error.message}</p><button type="button" onClick={() => query.refetch()}>Try again</button></div>;
}

export function MatchCard({ match }) {
  const live = match.group === 'live';
  return (
    <li className={styles.card}>
      <p className={styles.meta}><span className={live ? styles.live : styles.badge}>{publicStatus(match.status)}</span>{match.format} · {match.tournament.name}</p>
      <Link className={styles.title} to={`/matches/${match.id}`}>{match.teamA.name} v {match.teamB.name}</Link>
      {match.innings.map((innings) => (
        <p key={innings.number} className={styles.line}>
          <span>{(innings.battingTeamId === match.teamA.id ? match.teamA : match.teamB).name}</span>
          <strong>{innings.scorecard?.totalRuns ?? 0}/{innings.scorecard?.wickets ?? 0} <small>({overs(innings.scorecard?.legalBalls ?? 0)})</small></strong>
        </p>
      ))}
      <p className={styles.meta}>{match.resultSummary ?? `${formatTime(match.scheduledStart)} · ${match.venue.name}, ${match.venue.city}`}</p>
    </li>
  );
}

export function MatchList({ matches, empty }) {
  if (matches.length === 0) return <p className={styles.empty}>{empty}</p>;
  return <ul className={styles.grid}>{matches.map((match) => <MatchCard key={match.id} match={match} />)}</ul>;
}

/** Live, upcoming and finished matches of one tournament or team. */
export function MatchGroups({ matches }) {
  const groups = [['Live', matches.live], ['Upcoming', matches.upcoming], ['Results', matches.completed]].filter(([, list]) => list.length > 0);
  if (groups.length === 0) return <p className={styles.empty}>No matches have been scheduled yet.</p>;
  return groups.map(([title, list]) => <section key={title}><h2>{title}</h2><MatchList matches={list} /></section>);
}

export function LinkList({ items, to, empty, describe }) {
  if (items.length === 0) return <p className={styles.empty}>{empty}</p>;
  return (
    <ul className={styles.grid}>
      {items.map((item) => <li key={item.id} className={styles.card}><Link className={styles.title} to={`${to}/${item.id}`}>{item.name ?? item.fullName}</Link><span className={styles.meta}>{describe(item)}</span></li>)}
    </ul>
  );
}

export function Pager({ data, onPage }) {
  if (data.totalPages <= 1 && data.page <= 1) return null;
  return (
    <nav className={styles.pager} aria-label="Pages">
      <button type="button" disabled={data.page <= 1} onClick={() => onPage(data.page - 1)}>Previous</button>
      <span>Page {data.page} of {Math.max(1, data.totalPages)}</span>
      <button type="button" disabled={data.page >= data.totalPages} onClick={() => onPage(data.page + 1)}>Next</button>
    </nav>
  );
}
