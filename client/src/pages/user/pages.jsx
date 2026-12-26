import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAction, useApi, withParams } from '../../hooks/useApi.js';
import { useHome } from '../../hooks/usePublic.js';
import { Async, Outcome, Pages, SearchBox, Stats, useFilters } from '../../components/dashboard/ui.jsx';
import { MatchGroups, MatchList, formatTime } from '../../components/public/shared.jsx';
import { usePublicList } from '../../hooks/usePublic.js';
import { useAuthStore } from '../../stores/authStore.js';
import styles from '../../components/dashboard/dashboard.module.css';

const count = (feed) => feed.live.length + feed.upcoming.length + feed.completed.length;
export function MyCricket() {
  const name = useAuthStore((s) => s.user.displayName);
  const feed = useApi('/user/feed', { every: 15_000 });
  const home = useHome();
  return (
    <>
      <h1>Welcome, {name}</h1>
      <h2>Matches you follow</h2>
      <Async query={feed}>{(f) => (count(f) > 0 ? <MatchGroups matches={f} /> : <p className={styles.empty}>Follow teams, players or tournaments to see their matches here. <Link to="/user/favorites">Choose favorites</Link></p>)}</Async>
      <h2>Live everywhere</h2>
      <Async query={home}>{(h) => <MatchList matches={h.live} empty="No match is being played right now." />}</Async>
    </>
  );
}
const GROUP = { live: ['Live matches', 'No match is being played right now.'], upcoming: ['Upcoming matches', 'No upcoming matches yet.'], completed: ['Results', 'No finished matches yet.'] };
export function MatchesBy({ group }) {
  const mine = useApi('/user/feed', { every: 15_000 });
  const all = usePublicList('matches', { group, pageSize: 24 });
  return (
    <>
      <h1>{GROUP[group][0]}</h1>
      <h2>Your favorites</h2><Async query={mine}>{(f) => <MatchList matches={f[group]} empty="None from your favorites." />}</Async>
      <h2>All</h2><Async query={all}>{(d) => <MatchList matches={d.items} empty={GROUP[group][1]} />}</Async>
      <p><Link to={`/matches/${group}`}>Browse every page</Link></p>
    </>
  );
}

const KINDS = [['TEAM', 'teams', 'Teams'], ['PLAYER', 'players', 'Players'], ['TOURNAMENT', 'tournaments', 'Tournaments']];
const nameOf = (x) => x.name ?? x.fullName;
export function Favorites() {
  const favorites = useApi('/user/favorites');
  const action = useAction();
  return (
    <>
      <h1>Favorites</h1>
      <Outcome action={action} />
      <Async query={favorites}>
        {({ items }) => (
          <>
            {items.length === 0 ? <p className={styles.empty}>You do not follow anything yet.</p> : (
              <ul className={styles.list}>{items.map((f) => <li key={f.id}><Link to={`/${KINDS.find(([k]) => k === f.targetType)[1]}/${f.target.id}`}>{nameOf(f.target)}</Link><button type="button" disabled={action.busy} onClick={() => action.run('DELETE', `/user/favorites/${f.id}`, undefined, `You no longer follow ${nameOf(f.target)}.`)}>Stop following</button></li>)}</ul>
            )}
            {KINDS.map(([type, resource, title]) => <Finder key={type} type={type} resource={resource} title={title} followed={items} action={action} />)}
          </>
        )}
      </Async>
    </>
  );
}
function Finder({ type, resource, title, followed, action }) {
  const [search, setSearch] = useState('');
  const found = usePublicList(resource, { search: type === 'TOURNAMENT' ? '' : search, pageSize: 8 });
  return (
    <section className={styles.panel}>
      <h2>Find {title.toLowerCase()}</h2>
      {type !== 'TOURNAMENT' && <SearchBox value={search} onSearch={setSearch} label={`Search ${title.toLowerCase()}`} />}
      <Async query={found}>
        {({ items }) => (items.length === 0 ? <p className={styles.empty}>Nothing found.</p> : (
          <div className={styles.filters}>{items.map((x) => { const on = followed.some((f) => f.targetType === type && f.target.id === x.id); return <button key={x.id} type="button" disabled={on || action.busy} onClick={() => action.run('POST', '/user/favorites', { targetType: type, targetId: x.id }, `You now follow ${nameOf(x)}.`)}>{on ? `Following ${nameOf(x)}` : `Follow ${nameOf(x)}`}</button>; })}</div>
        ))}
      </Async>
    </section>
  );
}
export function UserStatistics() {
  const Top = ({ title, players, field }) => <section className={styles.panel}><h2>{title}</h2>{players.length === 0 ? <p className={styles.empty}>No finished matches yet.</p> : <ol>{players.map((p) => <li key={p.id}><Link to={`/players/${p.id}`}>{p.fullName}</Link>: {p[field]}</li>)}</ol>}</section>;
  return <><h1>Cricket statistics</h1><Async query={useHome()}>{(h) => <><Stats items={[['Matches', h.statistics.matches], ['Runs', h.statistics.runs], ['Wickets', h.statistics.wickets]]} /><Top title="Most runs" players={h.batters} field="runs" /><Top title="Most wickets" players={h.bowlers} field="wickets" /></>}</Async></>;
}
/** Matches this person opened while signed in. */
export function MatchHistory() {
  const [filters, set] = useFilters([]);
  const list = useApi(withParams('/user/history', { page: filters.page, pageSize: 12 }));
  const action = useAction();
  return (
    <>
      <h1>Match history</h1>
      <p>Matches you opened while signed in. Only you can see this.</p>
      <Outcome action={action} />
      <Async query={list}>
        {(data) => (data.total === 0 ? <p className={styles.empty}>You have not opened a match yet.</p> : (
          <>
            <button type="button" disabled={action.busy} onClick={() => action.run('DELETE', '/user/history', undefined, 'Your match history is empty.')}>Clear history</button>
            <ul className={styles.list}>
              {data.items.map(({ match: m, watchedAt }) => (
                <li key={m.id}>
                  <strong><Link to={`/matches/${m.id}`}>{m.teamA.name} v {m.teamB.name}</Link></strong><span>{m.resultSummary ?? m.tournament.name}</span><small>Opened {formatTime(watchedAt)}</small>
                  <button type="button" disabled={action.busy} aria-label={`Remove ${m.teamA.name} v ${m.teamB.name}`} onClick={() => action.run('DELETE', `/user/history/${m.id}`, undefined, 'Removed.')}>Remove</button>
                </li>
              ))}
            </ul>
            <Pages data={data} set={set} />
          </>
        ))}
      </Async>
    </>
  );
}
const NEWS = [['matchStart', 'A match starts'], ['matchResult', 'A match finishes'], ['liveRelevant', 'Big moments in live matches: innings breaks, and any player reaching 50, 100 or five wickets']];
const FOLLOWED = [['favoriteTeam', 'Teams I follow'], ['favoritePlayer', 'Players I follow, including when they reach 50, 100 or five wickets']];
export function Preferences() {
  const query = useApi('/user/preferences');
  const action = useAction();
  const Choices = ({ title, choices, saved }) => <fieldset><legend>{title}</legend>{choices.map(([key, text]) => <label key={key} className={styles.check}><input type="checkbox" checked={saved[key]} disabled={action.busy} onChange={(e) => action.run('PUT', '/user/preferences', { ...saved, [key]: e.target.checked })} />{text}</label>)}</fieldset>;
  return (
    <>
      <h1>Preferences</h1>
      <p>Notifications appear in your <Link to="/user/notifications">notifications list</Link>. You are never notified about every ball.</p>
      <Async query={query}>{(p) => <>{Choices({ title: 'Tell me when', choices: NEWS, saved: p })}{Choices({ title: 'For matches of', choices: FOLLOWED, saved: p })}<p className={styles.meta}>Matches of tournaments you follow always count.</p></>}</Async>
      <Outcome action={action} />
    </>
  );
}
