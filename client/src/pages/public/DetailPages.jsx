import { lazy, Suspense } from 'react';
import { Link, useParams } from 'react-router-dom';
import { usePointsTable, usePublicItem } from '../../hooks/usePublic.js';
import { LinkList, Loaded, MatchGroups, formatDates, roleText } from '../../components/public/shared.jsx';
import FollowButton from '../../components/public/FollowButton.jsx';
import styles from '../../components/public/public.module.css';

const TeamAnalytics = lazy(() => import('./AnalyticsPages.jsx').then((m) => ({ default: m.TeamAnalytics })));
const PlayerForm = lazy(() => import('./AnalyticsPages.jsx').then((m) => ({ default: m.PlayerForm })));
const waiting = <p role="status">Loading...</p>;
const show = (value) => value ?? '–';

export function TournamentPage() {
  const { tournamentId } = useParams();
  return (
    <Loaded query={usePublicItem('tournaments', tournamentId)} what="Tournament">
      {(t) => (
        <>
          <h1>{t.name}</h1>
          <p className={styles.meta}>{t.format} · {formatDates(t.startDate, t.endDate)}</p>
          <FollowButton type="TOURNAMENT" id={t.id} name={t.name} />
          {t.description && <p>{t.description}</p>}
          <p><Link to={`/points-table/${t.id}`}>Points table</Link> · <Link to={`/statistics?tournamentId=${t.id}&format=${t.format}`}>Leaderboards</Link></p>
          <MatchGroups matches={t.matches} />
          <section><h2>Teams</h2><LinkList items={t.teams} to="/teams" empty="No teams have joined yet." describe={(team) => team.countryCode} /></section>
        </>
      )}
    </Loaded>
  );
}

export function PointsTablePage() {
  const { tournamentId } = useParams();
  return (
    <Loaded query={usePointsTable(tournamentId)} what="Tournament">
      {({ tournament, rows }) => (
        <>
          <h1>Points table</h1>
          <p><Link to={`/tournaments/${tournament.id}`}>{tournament.name}</Link></p>
          {rows.length === 0 ? <p className={styles.empty}>No teams have joined yet.</p> : (
            <div className={styles.scroll}>
              <table>
                <thead><tr>{['Team', 'P', 'W', 'L', 'T', 'NR', 'NRR', 'Pts'].map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.team.id}>
                      <th scope="row"><Link to={`/teams/${r.team.id}`}>{r.team.name}</Link></th>
                      <td>{r.played}</td><td>{r.won}</td><td>{r.lost}</td><td>{r.tied}</td><td>{r.noResult}</td><td>{r.netRunRate > 0 ? '+' : ''}{r.netRunRate.toFixed(3)}</td><td><strong>{r.points}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className={styles.meta}>Two points for a win, one for a tie or no result. Teams level on points are ranked by net run rate.</p>
        </>
      )}
    </Loaded>
  );
}

export function TeamPage() {
  const { teamId } = useParams();
  return (
    <Loaded query={usePublicItem('teams', teamId)} what="Team">
      {(t) => (
        <>
          <h1>{t.name}</h1>
          <FollowButton type="TEAM" id={t.id} name={t.name} />
          <dl className={styles.figures}>{[['Played', t.record.played], ['Won', t.record.won], ['Lost', t.record.lost], ['Tied', t.record.tied]].map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
          <Suspense fallback={waiting}><TeamAnalytics teamId={teamId} /></Suspense>
          <MatchGroups matches={t.matches} />
          <section><h2>Players</h2><LinkList items={t.players} to="/players" empty="No players yet." describe={(p) => roleText(p.role)} /></section>
        </>
      )}
    </Loaded>
  );
}

const BATTING = [['Inns', 'innings'], ['Runs', 'runs'], ['HS', 'highest'], ['Avg', 'average'], ['SR', 'strikeRate'], ['NO', 'notOuts'], ['4s', 'fours'], ['6s', 'sixes']];
const BOWLING = [['Inns', 'innings'], ['Overs', 'overs'], ['Runs', 'runs'], ['Wkts', 'wickets'], ['Best', 'best'], ['Avg', 'average'], ['Econ', 'economy'], ['SR', 'strikeRate'], ['Mdns', 'maidens']];
function Figures({ title, columns, rows, part }) {
  return (
    <div className={styles.scroll}>
      <table>
        <caption>{title}</caption>
        <thead><tr><th scope="col">Format</th><th scope="col">Mat</th>{columns.map(([h]) => <th key={h} scope="col">{h}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr key={r.format}><th scope="row">{r.format}</th><td>{r.matches}</td>{columns.map(([h, key]) => <td key={h}>{show(r[part][key])}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

export function PlayerPage() {
  const { playerId } = useParams();
  return (
    <Loaded query={usePublicItem('players', playerId)} what="Player">
      {(p) => (
        <>
          <h1>{p.fullName}</h1>
          <FollowButton type="PLAYER" id={p.id} name={p.fullName} />
          <p className={styles.meta}>{[roleText(p.role), p.battingStyle, p.bowlingStyle].filter(Boolean).join(' · ')}</p>
          {p.team && <p><Link to={`/teams/${p.team.id}`}>{p.team.name}</Link></p>}
          <h2>Statistics</h2>
          {p.statistics.length === 0 ? <p className={styles.empty}>No finished matches yet.</p> : (
            <>
              <Figures title="Batting" columns={BATTING} rows={p.statistics} part="batting" />
              <Figures title="Bowling" columns={BOWLING} rows={p.statistics} part="bowling" />
              <Suspense fallback={waiting}><PlayerForm playerId={playerId} formats={p.statistics.map((s) => s.format)} /></Suspense>
              <p className={styles.meta}>From finished matches on Krikbuzz Live.</p>
            </>
          )}
        </>
      )}
    </Loaded>
  );
}
