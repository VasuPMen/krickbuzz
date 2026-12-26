import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useLiveMatch } from '../../hooks/useLiveMatch.js';
import { usePublicItem } from '../../hooks/usePublic.js';
import { apiRequest } from '../../services/apiClient.js';
import { useAuthStore } from '../../stores/authStore.js';
import { Loaded, formatTime, publicStatus } from '../../components/public/shared.jsx';
import { Choice } from '../../components/scoring/fields.jsx';
import ScoreHeader from '../../components/scoring/ScoreHeader.jsx';
import { Overs, Scorecard } from '../../components/scoring/Scorecard.jsx';
import scoring from '../../components/scoring/scoring.module.css';
import styles from '../../components/public/public.module.css';

const MatchAi = lazy(() => import('../../components/ai/ai.jsx').then((m) => ({ default: m.MatchAi })));

const MatchCharts = lazy(() => import('./AnalyticsPages.jsx').then((m) => ({ default: m.MatchCharts })));

/** The official state is loaded first; live updates start only after that. */
export default function MatchPage() {
  const { matchId } = useParams();
  return <Loaded query={usePublicItem('matches', matchId)} what="Match">{(match) => <Match key={matchId} match={match} />}</Loaded>;
}

/** Adds this match to the person's own history. It is a convenience, so a failure is not shown. */
function useMatchHistory(matchId) {
  const isUser = useAuthStore((s) => s.user?.role === 'USER');
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!isUser) return;
    apiRequest('/user/history', { method: 'POST', body: { matchId }, auth: true })
      .then(() => queryClient.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === 'api' && String(queryKey[1]).startsWith('/user/history') }))
      .catch(() => {});
  }, [isUser, matchId, queryClient]);
}

function Match({ match }) {
  const { matchId } = match;
  const queryClient = useQueryClient();
  const [tab, setTab] = useState('commentary');
  const [shown, setShown] = useState(null);
  useMatchHistory(matchId);
  const connected = useLiveMatch(matchId, ({ sequence }) => {
    if (sequence > match.version) queryClient.invalidateQueries({ queryKey: ['public', 'matches', matchId] });
  }, { guest: true });
  const names = useMemo(() => new Map(match.teams.flatMap((t) => t.players.map((p) => [p.id, p.name]))), [match.teams]);
  const innings = match.innings.find((i) => i.inningsId === shown) ?? match.innings.at(-1);
  const inPlay = match.status === 'LIVE' || match.status === 'INNINGS_BREAK';
  const tossWinner = match.toss && match.teams.find((t) => t.id === match.toss.winnerTeamId).name;

  return (
    <div className={scoring.workspace}>
      <ScoreHeader match={match} names={names} statusText={publicStatus} />
      <p className={styles.meta}>
        {inPlay && <span role="status">{connected ? 'Updating live. ' : 'Reconnecting... the score may be a little behind. '}</span>}
        {match.innings.length === 0 && `Starts ${formatTime(match.scheduledStart)}. `}
        {tossWinner && `${tossWinner} won the toss and chose to ${match.toss.decision === 'BAT' ? 'bat' : 'bowl'}. `}
        <Link to={`/tournaments/${match.tournament.id}`}>{match.tournament.name}</Link>
      </p>
      {innings ? (
        <section className={scoring.panel}>
          {match.innings.length > 1 && tab !== 'charts' && tab !== 'ai' && <Choice label="Innings" value={innings.inningsId} onChange={setShown} options={match.innings.map((i) => [i.inningsId, match.teams.find((t) => t.id === i.battingTeamId).name])} />}
          <Choice label="Details" value={tab} onChange={setTab} options={[['commentary', 'Commentary'], ['card', 'Scorecard'], ['overs', 'Overs'], ['charts', 'Charts'], ['ai', 'Match AI']]} />
          {tab === 'commentary' && (innings.commentary.length === 0 ? <p>The first ball has not been bowled yet.</p> : (
            <ol className={styles.commentary}>{innings.commentary.map((c) => <li key={c.id}><span className={styles.meta}>{c.over ?? '–'}</span><span className={styles.ball}>{c.label}</span><span>{c.text}</span></li>)}</ol>
          ))}
          {tab === 'card' && <Scorecard innings={innings} />}
          {tab === 'overs' && <Overs innings={innings} />}
          {tab === 'charts' && <Suspense fallback={<p role="status">Loading...</p>}><MatchCharts matchId={matchId} version={match.version} /></Suspense>}
          {tab === 'ai' && <Suspense fallback={<p role="status">Loading...</p>}><MatchAi matchId={matchId} version={match.version} /></Suspense>}
        </section>
      ) : <p className={styles.empty}>{publicStatus(match.status) === 'Upcoming' ? 'The scorecard and commentary will appear here when play starts.' : 'No play took place.'}</p>}
      {match.teams.some((t) => t.players.length > 0) && (
        <section className={scoring.panel}>
          <h2>Playing XIs</h2>
          <div className={styles.columns}>{match.teams.map((t) => <div key={t.id}><h3><Link to={`/teams/${t.id}`}>{t.name}</Link></h3><ul>{t.players.map((p) => <li key={p.id}><Link to={`/players/${p.id}`}>{p.name}</Link></li>)}</ul></div>)}</div>
        </section>
      )}
    </div>
  );
}
