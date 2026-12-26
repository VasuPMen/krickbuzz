import { useState } from 'react';
import { NavLink, useSearchParams } from 'react-router-dom';
import { usePublicList } from '../../hooks/usePublic.js';
import { LinkList, Loaded, MatchList, Pager, formatDates, roleText } from '../../components/public/shared.jsx';
import styles from '../../components/public/public.module.css';

/** The page number lives in the address, so Back and shared links work. */
function usePage() {
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number.parseInt(params.get('page'), 10) || 1);
  return [page, (next) => setParams((p) => { p.set('page', next); return p; }), params, setParams];
}

const TABS = [['/matches', 'All'], ['/matches/live', 'Live'], ['/matches/upcoming', 'Upcoming'], ['/matches/completed', 'Completed']];
const EMPTY = { live: 'No match is being played right now.', upcoming: 'No upcoming matches yet.', completed: 'No finished matches yet.' };

export function MatchesPage({ group }) {
  const [page, setPage] = usePage();
  const matches = usePublicList('matches', { group, page, pageSize: 12 });
  return (
    <section>
      <h1>Matches</h1>
      <nav className={styles.tabs} aria-label="Match lists">{TABS.map(([to, text]) => <NavLink key={to} to={to} end>{text}</NavLink>)}</nav>
      <Loaded query={matches} what="Matches">{(data) => <><MatchList matches={data.items} empty={EMPTY[group] ?? 'No matches yet.'} /><Pager data={data} onPage={setPage} /></>}</Loaded>
    </section>
  );
}

export function TournamentsPage() {
  const [page, setPage] = usePage();
  const tournaments = usePublicList('tournaments', { page, pageSize: 12 });
  return (
    <section>
      <h1>Tournaments</h1>
      <Loaded query={tournaments} what="Tournaments">
        {(data) => <><LinkList items={data.items} to="/tournaments" empty="No tournaments yet." describe={(t) => `${t.format} · ${formatDates(t.startDate, t.endDate)}`} /><Pager data={data} onPage={setPage} /></>}
      </Loaded>
    </section>
  );
}

function SearchablePage({ title, resource, noun, describe }) {
  const [page, setPage, params, setParams] = usePage();
  const search = params.get('search') ?? '';
  const [text, setText] = useState(search);
  const items = usePublicList(resource, { search, page, pageSize: 24 });
  return (
    <section>
      <h1>{title}</h1>
      <form role="search" className={styles.search} onSubmit={(e) => { e.preventDefault(); setParams(text.trim() ? { search: text.trim() } : {}); }}>
        <input type="search" aria-label={`Search ${noun}`} placeholder={`Search ${noun}`} value={text} maxLength={60} onChange={(e) => setText(e.target.value)} />
        <button type="submit">Search</button>
      </form>
      <Loaded query={items} what={title}>
        {(data) => <><LinkList items={data.items} to={`/${resource}`} empty={search ? `No ${noun} match "${search}".` : `No ${noun} yet.`} describe={describe} /><Pager data={data} onPage={setPage} /></>}
      </Loaded>
    </section>
  );
}
export const TeamsPage = () => <SearchablePage title="Teams" resource="teams" noun="teams" describe={(t) => t.countryCode} />;
export const PlayersPage = () => <SearchablePage title="Players" resource="players" noun="players" describe={(p) => `${roleText(p.role)}${p.team ? ` · ${p.team.name}` : ''}`} />;
