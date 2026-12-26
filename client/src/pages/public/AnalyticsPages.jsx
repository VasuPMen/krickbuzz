import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAnalytics, usePublicList } from '../../hooks/usePublic.js';
import { Bars, Lines, Ranking } from '../../components/charts/charts.jsx';
import { DataTable, Filter, Pages, Stats, useFilters } from '../../components/dashboard/ui.jsx';
import { Loaded, formatTime } from '../../components/public/shared.jsx';
import { Choice } from '../../components/scoring/fields.jsx';
import styles from '../../components/dashboard/dashboard.module.css';

const FORMATS = [['T20I', 'T20I'], ['ODI', 'ODI']];
const show = (value) => value ?? '–';
const OUTCOME = { W: 'Won', L: 'Lost', T: 'Tied', N: 'No result' };
const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });

const VIEWS = [['totalRuns', 'Runs'], ['runRate', 'Run rate'], ['totalWickets', 'Wickets'], ['runs', 'Runs per over']];
const TITLES = { totalRuns: 'Total runs after each over', runRate: 'Run rate after each over', totalWickets: 'Wickets lost after each over', runs: 'Runs scored in each over' };
export function MatchCharts({ matchId, version }) {
  const [view, setView] = useState('totalRuns');
  return (
    <Loaded query={useAnalytics(`matches/${matchId}/charts`, {}, { version })} what="Match">
      {({ innings, teams }) => {
        const played = innings.filter((i) => i.overs.length > 0);
        if (played.length === 0) return <p className={styles.empty}>Charts appear once an over has been started.</p>;
        const series = played.map((i) => [`i${i.number}`, teams.find((t) => t.id === i.battingTeamId).name]);
        const last = Math.max(...played.map((i) => i.overs.at(-1).over));
        const data = Array.from({ length: last }, (_, n) => Object.assign({ over: n + 1 }, ...played.map((i) => { const o = i.overs.find((x) => x.over === n + 1); return { [`i${i.number}`]: o?.[view], [`w${i.number}`]: o?.wickets }; })));
        const extra = played.filter((i) => i.otherRuns > 0);
        return (
          <div className={styles.scope}>
            <Choice label="Chart" value={view} onChange={setView} options={VIEWS} />
            <h3>{TITLES[view]}</h3>
            {view === 'runs' ? <Bars data={data} x="over" series={series} label={TITLES[view]} /> : <Lines data={data} x="over" xLabel="Over" series={series} label={TITLES[view]} />}
            {extra.map((i) => <p key={i.number} className={styles.meta}>{teams.find((t) => t.id === i.battingTeamId).name} also have {i.otherRuns} penalty runs that belong to no over.</p>)}
            <details><summary>Show the numbers</summary><DataTable rows={data} rowKey={(r) => r.over} empty="" columns={[['Over', (r) => r.over], ...played.flatMap((i, n) => [[series[n][1], (r) => show(r[`i${i.number}`])], [`${series[n][1]} wickets in the over`, (r) => show(r[`w${i.number}`])]])]} /></details>
          </div>
        );
      }}
    </Loaded>
  );
}

const BOARDS = { runs: 'Most runs', highest: 'Highest score', average: 'Best batting average', strikeRate: 'Best batting strike rate', fours: 'Most fours', sixes: 'Most sixes', wickets: 'Most wickets', bowlingAverage: 'Best bowling average', economy: 'Best economy', bowlingStrikeRate: 'Best bowling strike rate', maidens: 'Most maidens' };
const UNIT = { outs: 'dismissal', balls: 'balls faced', legalBalls: 'balls bowled', wickets: 'wicket' };
export function StatisticsPage() {
  const [filters, set] = useFilters(['board', 'format', 'tournamentId']);
  const board = filters.board || 'runs';
  const format = filters.format || 'T20I';
  const tournaments = usePublicList('tournaments', { pageSize: 100 });
  return (
    <section className={styles.scope}>
      <h1>Statistics</h1>
      <p><Link to="/compare-teams">Compare two teams</Link></p>
      <div className={styles.filters}>
        <Filter label="Leaderboard" all="Choose" value={board} onChange={(v) => set('board', v)} options={Object.entries(BOARDS)} />
        <Filter label="Format" all="Choose" value={format} onChange={(v) => set('format', v)} options={FORMATS} />
        <Filter label="Tournament" all="All tournaments" value={filters.tournamentId} onChange={(v) => set('tournamentId', v)} options={(tournaments.data?.items ?? []).map((t) => [t.id, `${t.name} (${t.format})`])} />
      </div>
      <h2>{BOARDS[board]}</h2>
      <Loaded query={useAnalytics('leaderboards', { board, format, tournamentId: filters.tournamentId, page: filters.page, pageSize: 10 })} what="Leaderboard">
        {(data) => (
          <>
            <p className={styles.meta}>Finished matches only.{data.minimum && ` Needs at least ${data.minimum.amount} ${UNIT[data.minimum.of]}.`}</p>
            {data.items.length === 0 ? <p className={styles.empty}>Nobody qualifies yet.</p> : (
          <>
            <Ranking data={data.items.map((i) => ({ name: i.player.fullName, value: i.value }))} name="name" value="value" label={BOARDS[board]} />
            <DataTable rows={data.items} rowKey={(r) => r.player.id} empty="" columns={[['Place', (r) => r.place], ['Player', (r) => <Link to={`/players/${r.player.id}`}>{r.player.fullName}</Link>], ['Team', (r) => r.player.team?.name ?? '–'], ['Innings', (r) => r.innings], [BOARDS[board], (r) => r.value]]} />
            <Pages data={data} set={set} />
          </>
            )}
          </>
        )}
      </Loaded>
    </section>
  );
}

const Form = ({ form }) => <p>Recent form, newest first: <strong>{form.map((o) => OUTCOME[o]).join(', ')}</strong></p>;
export function TeamAnalytics({ teamId }) {
  const [format, setFormat] = useState('T20I');
  return (
    <section className={styles.scope}>
      <h2>Performance</h2>
      <Choice label="Format" value={format} onChange={setFormat} options={FORMATS} />
      <Loaded query={useAnalytics(`teams/${teamId}/analytics`, { format })} what="Team">
        {(t) => (t.record.matches === 0 ? <p className={styles.empty}>No finished {format} matches yet.</p> : (
          <>
            <Form form={t.form} />
            <Stats items={[['Matches', t.record.matches], ['Won', t.record.won], ['Batting run rate', show(t.batting.runRate)], ['Bowling run rate', show(t.bowling.runRate)], ['Highest total', show(t.batting.highest)], ['Lowest all out', show(t.batting.lowestAllOut)]]} />
            <Bars data={[...t.recent].reverse().map((m) => ({ match: `${m.opponent}, ${day.format(new Date(m.date))}`, ...m }))} x="match" series={[['scored', 'Runs scored'], ['conceded', 'Runs conceded']]} label="Runs scored and conceded in recent matches" />
            <DataTable rows={t.recent} rowKey={(m) => m.matchId} empty="" columns={[['Match', (m) => <Link to={`/matches/${m.matchId}`}>v {m.opponent}</Link>], ['Date', (m) => formatTime(m.date)], ['Result', (m) => OUTCOME[m.outcome]], ['Scored', (m) => show(m.scored)], ['Conceded', (m) => show(m.conceded)]]} />
          </>
        ))}
      </Loaded>
    </section>
  );
}

export function PlayerForm({ playerId, formats }) {
  const [format, setFormat] = useState(formats[0]);
  return (
    <section className={styles.scope}>
      <h2>Form</h2>
      {formats.length > 1 && <Choice label="Format" value={format} onChange={setFormat} options={formats.map((f) => [f, f])} />}
      <Loaded query={useAnalytics(`players/${playerId}/analytics`, { format })} what="Player">
        {({ form }) => (form.length === 0 ? <p className={styles.empty}>This player has not batted or bowled yet.</p> : (
          <>
            <Bars data={form.map((m) => ({ ...m, match: day.format(new Date(m.date)) }))} x="match" series={[['runs', 'Runs'], ['wickets', 'Wickets']]} label="Runs and wickets in recent matches" />
            <DataTable rows={form} rowKey={(m) => m.matchId} empty="" columns={[['Match', (m) => <Link to={`/matches/${m.matchId}`}>{formatTime(m.date)}</Link>], ['Batting', (m) => (m.runs === null ? 'Did not bat' : `${m.runs}${m.notOut ? '*' : ''} (${m.balls})`)], ['Bowling', (m) => (m.wickets === null ? 'Did not bowl' : `${m.wickets}/${m.conceded}`)]]} />
          </>
        ))}
      </Loaded>
    </section>
  );
}

const ROWS = [['Matches', (t) => t.record.matches], ['Won', (t) => t.record.won], ['Lost', (t) => t.record.lost], ['Tied', (t) => t.record.tied], ['Runs scored', (t) => t.batting.runs], ['Batting run rate', (t) => t.batting.runRate], ['Highest total', (t) => t.batting.highest], ['Wickets taken', (t) => t.bowling.wickets], ['Bowling run rate', (t) => t.bowling.runRate]];
export function CompareTeamsPage() {
  const [filters, set] = useFilters(['a', 'b', 'format']);
  const { a, b } = filters;
  const format = filters.format || 'T20I';
  const options = (usePublicList('teams', { pageSize: 100 }).data?.items ?? []).map((t) => [t.id, t.name]);
  const ready = Boolean(a && b && a !== b);
  const result = useAnalytics('compare-teams', { a, b, format }, { enabled: ready });
  return (
    <section className={styles.scope}>
      <h1>Compare teams</h1>
      <div className={styles.filters}>
        <Filter label="First team" all="Choose" value={a} onChange={(v) => set('a', v)} options={options.filter(([id]) => id !== b)} />
        <Filter label="Second team" all="Choose" value={b} onChange={(v) => set('b', v)} options={options.filter(([id]) => id !== a)} />
        <Filter label="Format" all="Choose" value={format} onChange={(v) => set('format', v)} options={FORMATS} />
      </div>
      {!ready ? <p className={styles.empty}>Choose two teams.</p> : (
        <Loaded query={result} what="Team">
          {({ teams: [x, y], headToHead: h }) => (
            <>
              <p>{h.matches === 0 ? 'They have not finished a match against each other yet.' : `Against each other: ${h.matches} played, ${x.team.name} won ${h.wonByFirst}, ${y.team.name} won ${h.wonBySecond}, ${h.tied} tied, ${h.noResult} without a result.`}</p>
              <Bars data={[['Batting run rate', (t) => t.batting.runRate], ['Bowling run rate', (t) => t.bowling.runRate]].map(([name, of]) => ({ name, x: of(x), y: of(y) }))} x="name" series={[['x', x.team.name], ['y', y.team.name]]} label="Runs per over when batting and when bowling" />
              <p className={styles.meta}>Higher is better when batting. Lower is better when bowling.</p>
              <DataTable rows={ROWS.map(([name, of]) => ({ name, x: show(of(x)), y: show(of(y)) }))} rowKey={(r) => r.name} empty="" columns={[['Figure', (r) => r.name], [x.team.name, (r) => r.x], [y.team.name, (r) => r.y]]} />
            </>
          )}
        </Loaded>
      )}
    </section>
  );
}
