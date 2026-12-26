import { Link } from 'react-router-dom';
import { useHome } from '../hooks/usePublic.js';
import { LinkList, Loaded, MatchList, formatDates } from '../components/public/shared.jsx';
import styles from '../components/public/public.module.css';

function Leaders({ title, players, field, unit }) {
  return (
    <section>
      <h3>{title}</h3>
      {players.length === 0 ? <p className={styles.empty}>No finished matches yet.</p> : (
        <ol>{players.map((p) => <li key={p.id}><Link to={`/players/${p.id}`}>{p.fullName}</Link>{p.team ? ` (${p.team.name})` : ''}: {p[field]} {unit}</li>)}</ol>
      )}
    </section>
  );
}

export default function HomePage() {
  const home = useHome();
  return (
    <Loaded query={home} what="Home page">
      {(data) => (
        <>
          <h1>Live international cricket</h1>
          <section><h2>Live now</h2><MatchList matches={data.live} empty="No match is being played right now." /></section>
          <section><h2>Upcoming matches</h2><MatchList matches={data.upcoming} empty="No upcoming matches yet." /></section>
          <section><h2>Recent results</h2><MatchList matches={data.recent} empty="No finished matches yet." /></section>
          <section><h2>Tournaments</h2><LinkList items={data.tournaments} to="/tournaments" empty="No current tournaments." describe={(t) => `${t.format} · ${formatDates(t.startDate, t.endDate)}`} /></section>
          <section>
            <h2>Statistics</h2>
            <dl className={styles.figures}>
              {[['Matches completed', data.statistics.matches], ['Runs', data.statistics.runs], ['Wickets', data.statistics.wickets]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value.toLocaleString()}</dd></div>)}
            </dl>
            <div className={styles.columns}>
              <Leaders title="Most runs" players={data.batters} field="runs" unit="runs" />
              <Leaders title="Most wickets" players={data.bowlers} field="wickets" unit="wickets" />
            </div>
          </section>
          <section><h2>Teams</h2><LinkList items={data.teams} to="/teams" empty="No teams yet." describe={(t) => t.countryCode} /></section>
        </>
      )}
    </Loaded>
  );
}
