import { lazy, Suspense, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAction, useApi, withParams } from '../../hooks/useApi.js';
import { Async, DataTable, Filter, Outcome, Pages, SearchBox, SimpleForm, Stats, useFilters } from '../../components/dashboard/ui.jsx';
import { LiveMonitor, MATCH_STATUS, TOURNAMENT_STATUS, matchColumns } from '../../components/dashboard/shared.jsx';
import { ConfirmButton } from '../../components/scoring/fields.jsx';
import { formatDates, formatTime, roleText } from '../../components/public/shared.jsx';
import { MatchInsights } from '../../components/ai/ai.jsx';
import styles from '../../components/dashboard/dashboard.module.css';

const Bars = lazy(() => import('../../components/charts/charts.jsx').then((m) => ({ default: m.Bars })));
const PLAYER_ROLES = ['BATTER', 'BOWLER', 'ALL_ROUNDER', 'WICKET_KEEPER'].map((r) => [r, roleText(r)]);
const pairs = (data) => (data?.items ?? []).map((x) => [x.id, x.name]);
const useOptions = (name) => pairs(useApi(`/admin-views/${name}?pageSize=100`).data);

export function Overview() {
  return (
    <>
      <h1>Your tournaments today</h1>
      <Async query={useApi('/admin/overview', { every: 30_000 })}>
        {(o) => <Stats items={[['Live matches', o.matches.live], ['Upcoming', o.matches.upcoming], ['Completed', o.matches.completed], ['Tournaments', o.tournaments], ['Active operators', o.operators.active], ['Teams', o.masterData.teams], ['Players', o.masterData.players], ['Venues', o.masterData.venues]]} />}
      </Async>
      <h2>Live now</h2><LiveMonitor path="/admin-views/matches" />
      <h2>To prepare</h2>
      <Async query={useApi('/admin-views/matches?status=SCHEDULED&pageSize=5')}>{(d) => <DataTable rows={d.items} columns={matchColumns((m) => `/admin/matches/${m.id}`)} empty="Every match is prepared." />}</Async>
    </>
  );
}

export function Tournaments() {
  const [filters, set] = useFilters(['status']);
  const action = useAction();
  return (
    <>
      <h1>Tournaments</h1>
      <details className={styles.panel}>
        <summary>Create a tournament</summary>
        <SimpleForm submit="Create tournament" busy={action.busy} onSubmit={(input) => action.run('POST', '/admin/tournaments', input, 'Tournament created.')} fields={[
          { name: 'name', label: 'Name', required: true, minLength: 3, maxLength: 80 }, { name: 'format', label: 'Format', required: true, options: [['T20I', 'T20I'], ['ODI', 'ODI']] }, { name: 'startDate', label: 'First day', type: 'date', required: true }, { name: 'endDate', label: 'Last day', type: 'date', required: true }, { name: 'description', label: 'Description (optional)', maxLength: 1000 }]} />
        <Outcome action={action} />
      </details>
      <Filter label="Status" value={filters.status} onChange={(v) => set('status', v)} options={Object.entries(TOURNAMENT_STATUS)} />
      <Async query={useApi(withParams('/admin-views/tournaments', filters))}>
        {(data) => <><DataTable rows={data.items} empty="No tournaments yet." columns={[['Name', (t) => <Link to={`/admin/tournaments/${t.id}`}>{t.name}</Link>], ['Format', (t) => t.format], ['Status', (t) => TOURNAMENT_STATUS[t.status]], ['Dates', (t) => formatDates(t.startDate, t.endDate)], ['Teams', (t) => t._count.teams], ['Matches', (t) => t._count.matches]]} /><Pages data={data} set={set} /></>}
      </Async>
    </>
  );
}

export function Tournament() {
  const { id } = useParams();
  const teams = useOptions('teams');
  const action = useAction();
  return (
    <Async query={useApi(`/admin-views/tournaments/${id}`)}>
      {(t) => (
        <>
          <h1>{t.name}</h1>
          <p className={styles.meta}>{t.format} · {formatDates(t.startDate, t.endDate)}</p>
          <Outcome action={action} />
          <div className={styles.filters}>
            <Filter label="Status" value={t.status} all="Choose" onChange={(status) => status && action.run('PATCH', `/admin/tournaments/${id}/status`, { status })} options={Object.entries(TOURNAMENT_STATUS)} />
            <SimpleForm submit="Add team" busy={action.busy} onSubmit={(input) => action.run('POST', `/admin/tournaments/${id}/teams`, input, 'Team added.')} fields={[{ name: 'teamId', label: 'Team', required: true, options: teams.filter(([teamId]) => !t.teams.some((x) => x.id === teamId)) }]} />
          </div>
          <h2>Teams and squads</h2>
          {t.teams.length === 0 && <p className={styles.empty}>Add the teams that take part.</p>}
          {t.teams.map((team) => <Squad key={team.id} team={team} tournamentId={id} action={action} />)}
          <p><Link to={`/admin/analytics?tournament=${id}`}>Analytics</Link></p>
        </>
      )}
    </Async>
  );
}
function Squad({ team, tournamentId, action }) {
  const players = useApi(`/admin-views/players?teamId=${team.id}&pageSize=100`);
  const free = (players.data?.items ?? []).filter((p) => !team.squad.some((s) => s.id === p.id));
  return (
    <section className={styles.panel}>
      <h2>{team.name}: {team.squad.length} in the squad</h2>
      {!team.squadId ? (
        <div className={styles.filters}>
          <button type="button" className={styles.primary} disabled={action.busy} onClick={() => action.run('POST', '/admin/squads', { tournamentId, teamId: team.id }, 'Squad created. Now add players.')}>Create squad</button>
          <button type="button" disabled={action.busy} onClick={() => action.run('DELETE', `/admin/tournaments/${tournamentId}/teams/${team.id}`, undefined, 'Team removed.')}>Remove team</button>
        </div>
      ) : (
        <>
          <ul className={styles.picker}>{team.squad.map((p) => <li key={p.id}>{p.fullName} <small>({roleText(p.role)})</small> <button type="button" disabled={action.busy} aria-label={`Remove ${p.fullName}`} onClick={() => action.run('DELETE', `/admin/squads/${team.squadId}/players/${p.id}`, undefined, `${p.fullName} removed.`)}>Remove</button></li>)}</ul>
          {free.length > 0 ? <SimpleForm key={team.squad.length} submit="Add player" busy={action.busy} onSubmit={(input) => action.run('POST', `/admin/squads/${team.squadId}/players`, input, 'Player added.')} fields={[{ name: 'playerId', label: 'Player', required: true, options: free.map((p) => [p.id, p.fullName]) }]} /> : <p className={styles.meta}>Every player of this team is in the squad.</p>}
        </>
      )}
    </section>
  );
}

/** Shared records that any Admin can maintain: list, search, add and edit. */
function Records({ title, resource, singular, fields, columns, toForm, clean = (x) => x }) {
  const [filters, set] = useFilters(['search']);
  const [editing, setEditing] = useState(null);
  const action = useAction();
  return (
    <>
      <h1>{title}</h1>
      <details className={styles.panel}><summary>Add a {singular}</summary><SimpleForm submit={`Add ${singular}`} busy={action.busy} fields={fields} onSubmit={(input) => action.run('POST', `/admin/${resource}`, clean(input), 'Added.')} /></details>
      {editing && <section className={styles.panel}><h2>Edit {editing.name ?? editing.fullName}</h2><SimpleForm key={editing.id} initial={toForm(editing)} submit="Save changes" busy={action.busy} fields={fields.filter((f) => !f.fixed)} onSubmit={async (input) => { const saved = await action.run('PATCH', `/admin/${resource}/${editing.id}`, clean(input)); if (saved) setEditing(null); return saved; }} /><button type="button" onClick={() => setEditing(null)}>Cancel</button></section>}
      <Outcome action={action} />
      <SearchBox key={filters.search} value={filters.search} onSearch={(v) => set('search', v)} label={`Search ${resource}`} />
      <Async query={useApi(withParams(`/admin-views/${resource}`, filters))}>{(data) => <><DataTable rows={data.items} empty={`No ${resource} found.`} columns={[...columns, ['Actions', (row) => <button type="button" onClick={() => setEditing(row)}>Edit</button>]]} /><Pages data={data} set={set} /></>}</Async>
    </>
  );
}
export const Teams = () => <Records title="Teams" resource="teams" singular="team" toForm={(t) => ({ name: t.name })} columns={[['Name', (t) => t.name], ['Code', (t) => t.countryCode]]} fields={[{ name: 'name', label: 'Name', required: true, minLength: 2, maxLength: 60 }, { name: 'countryCode', label: 'Country code (three capitals)', required: true, pattern: '[A-Z]{3}', maxLength: 3, fixed: true }]} />;
export function Players() {
  const teams = useOptions('teams');
  return <Records title="Players" resource="players" singular="player" toForm={(p) => ({ fullName: p.fullName, role: p.role, teamId: p.teamId ?? '', battingStyle: p.battingStyle ?? '', bowlingStyle: p.bowlingStyle ?? '' })} columns={[['Name', (p) => p.fullName], ['Role', (p) => roleText(p.role)], ['Team', (p) => p.team?.name ?? 'None']]} fields={[{ name: 'fullName', label: 'Full name', required: true, minLength: 2, maxLength: 80 }, { name: 'role', label: 'Role', required: true, options: PLAYER_ROLES }, { name: 'teamId', label: 'Team', options: teams }, { name: 'battingStyle', label: 'Batting style', maxLength: 40 }, { name: 'bowlingStyle', label: 'Bowling style', maxLength: 40 }]} />;
}
export const Venues = () => <Records title="Venues" resource="venues" singular="venue" toForm={(v) => ({ name: v.name, city: v.city, country: v.country, capacity: v.capacity ?? '' })} columns={[['Name', (v) => v.name], ['City', (v) => v.city], ['Country', (v) => v.country], ['Capacity', (v) => v.capacity?.toLocaleString() ?? '–']]} fields={[{ name: 'name', label: 'Name', required: true, minLength: 2 }, { name: 'city', label: 'City', required: true, minLength: 2 }, { name: 'country', label: 'Country', required: true, minLength: 2 }, { name: 'capacity', label: 'Capacity', type: 'number', min: 1, max: 200000 }]} />;

export function Matches() {
  const [filters, set] = useFilters(['status', 'tournamentId']);
  const tournaments = useOptions('tournaments');
  const venues = useOptions('venues');
  const [tournamentId, setTournament] = useState('');
  const chosen = useApi(`/admin-views/tournaments/${tournamentId}`, { enabled: Boolean(tournamentId) });
  const teams = tournamentId && chosen.data?.id === tournamentId ? chosen.data.teams.map((t) => [t.id, t.name]) : [];
  const action = useAction();
  return (
    <>
      <h1>Fixtures</h1>
      <details className={styles.panel}>
        <summary>Create a fixture</summary>
        <Filter label="Tournament" all="Choose" value={tournamentId} onChange={setTournament} options={tournaments} />
        {tournamentId && <SimpleForm key={tournamentId} submit="Create fixture" busy={action.busy} onSubmit={(input) => action.run('POST', '/admin/matches', { ...input, tournamentId, scheduledStart: new Date(input.scheduledStart).toISOString() }, 'Fixture created.')} fields={[
          { name: 'teamAId', label: 'Team A', required: true, options: teams }, { name: 'teamBId', label: 'Team B', required: true, options: teams }, { name: 'venueId', label: 'Venue', required: true, options: venues }, { name: 'scheduledStart', label: 'Start (your local time)', type: 'datetime-local', required: true }]} />}
        <Outcome action={action} />
      </details>
      <div className={styles.filters}>
        <Filter label="Status" value={filters.status} onChange={(v) => set('status', v)} options={Object.entries(MATCH_STATUS)} />
        <Filter label="Tournament" value={filters.tournamentId} onChange={(v) => set('tournamentId', v)} options={tournaments} />
      </div>
      <Async query={useApi(withParams('/admin-views/matches', filters), { every: 30_000 })}>{(data) => <><DataTable rows={data.items} columns={matchColumns((m) => `/admin/matches/${m.id}`)} empty="No fixtures match." /><Pages data={data} set={set} /></>}</Async>
    </>
  );
}

const CHECKS = { playingXITeamA: 'Playing XI, first team', playingXITeamB: 'Playing XI, second team', tossRecorded: 'Toss', operatorAssigned: 'Operator assigned', operatorEligible: 'Operator active', statusAllowsReady: 'Not started yet' };
/** Everything a match needs before scoring can start, on one page. */
export function MatchSetup() {
  const { id } = useParams();
  const match = useApi(`/admin/matches/${id}`);
  const tournament = useApi(`/admin-views/tournaments/${match.data?.tournamentId}`, { enabled: Boolean(match.data) });
  const readiness = useApi(`/admin/matches/${id}/readiness`);
  const history = useApi(`/admin/matches/${id}/assignments`);
  const operators = useApi('/admin/operators?pageSize=100');
  const action = useAction();
  return (
    <Async query={match}>
      {(m) => (
        <Async query={tournament}>
          {(t) => {
            const team = (teamId) => t.teams.find((x) => x.id === teamId);
            const [a, b] = [team(m.teamAId), team(m.teamBId)];
            const editable = m.status === 'SCHEDULED' || m.status === 'READY';
            const available = (operators.data?.items ?? []).filter((o) => o.status === 'ACTIVE');
            return (
              <>
                <h1>{a.name} v {b.name}</h1>
                <p className={styles.meta}>{t.name} · {formatTime(m.scheduledStart)} · {MATCH_STATUS[m.status]}{m.resultSummary ? ` · ${m.resultSummary}` : ''}</p>
                {!editable && <p>The match has started, so its setup is fixed. <Link to={`/matches/${id}`}>Open the scorecard</Link></p>}
                <Outcome action={action} />
                {editable && (
                  <>
                    <section className={styles.panel}>
                      <h2>Readiness</h2>
                      <Async query={readiness}>{(r) => <><ul>{Object.entries(r.checks).map(([k, ok]) => <li key={k}>{ok ? '✓' : '✗'} {CHECKS[k]}</li>)}</ul>{m.status === 'READY' ? <p>Ready. The operator can start scoring.</p> : <button type="button" className={styles.primary} disabled={!r.ready || action.busy} onClick={() => action.run('POST', `/admin/matches/${id}/ready`, undefined, 'Marked ready for scoring.')}>Mark ready for scoring</button>}</>}</Async>
                    </section>
                    {[a, b].map((x) => <PlayingXI key={`${x.id}:${m.playingXI[x.id].join()}`} team={x} saved={m.playingXI[x.id]} busy={action.busy} onSave={(playerIds) => action.run('PUT', `/admin/matches/${id}/playing-xi`, { teamId: x.id, playerIds }, `${x.name}: playing XI saved.`)} />)}
                    <section className={styles.panel}>
                      <h2>Toss</h2>
                      <SimpleForm key={`${m.toss?.winnerTeamId}${m.toss?.decision}`} initial={m.toss ? { winnerTeamId: m.toss.winnerTeamId, decision: m.toss.decision } : {}} submit="Save toss" busy={action.busy} onSubmit={(input) => action.run('PUT', `/admin/matches/${id}/toss`, input, 'Toss saved.')} fields={[{ name: 'winnerTeamId', label: 'Won by', required: true, options: [[a.id, a.name], [b.id, b.name]] }, { name: 'decision', label: 'Chose to', required: true, options: [['BAT', 'Bat'], ['BOWL', 'Bowl']] }]} />
                      {m.battingFirstTeamId && <p>{team(m.battingFirstTeamId).name} bat first.</p>}
                    </section>
                    <section className={styles.panel}>
                      <h2>Scoring Operator</h2>
                      <SimpleForm key={m.activeOperatorId ?? 'none'} initial={m.activeOperatorId ? { operatorId: m.activeOperatorId } : {}} submit="Assign" busy={action.busy} onSubmit={(input) => action.run('POST', `/admin/matches/${id}/operator`, input, 'Operator assigned and notified.')} fields={[{ name: 'operatorId', label: 'Operator', required: true, options: available.map((o) => [o.id, `${o.displayName} (${o.openAssignments} open)`]) }]} />
                      {available.length === 0 && <p>You have no active operator. <Link to="/admin/operators">Create one</Link></p>}
                    </section>
                    <Officials key={JSON.stringify(m.officials)} saved={m.officials} busy={action.busy} onSave={(officials) => action.run('PUT', `/admin/matches/${id}/officials`, { officials }, 'Officials saved.')} />
                  </>
                )}
                <Async query={history}>{({ items }) => <DataTable caption="Assignment history" rows={items} empty="No operator has been assigned yet." columns={[['Operator', (h) => h.operatorName], ['From', (h) => formatTime(h.assignedAt)], ['Until', (h) => (h.unassignedAt ? formatTime(h.unassignedAt) : 'Now')]]} />}</Async>
              </>
            );
          }}
        </Async>
      )}
    </Async>
  );
}
function PlayingXI({ team, saved, busy, onSave }) {
  const [chosen, setChosen] = useState(saved);
  const toggle = (id) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));
  return (
    <section className={styles.panel}>
      <h2>{team.name}: playing XI ({chosen.length} of 11)</h2>
      {team.squad.length < 11 ? <p>The squad has only {team.squad.length} players. Add more on the tournament page.</p> : (
        <>
          <p className={styles.meta}>Tick players in batting order.</p>
          <ul className={styles.picker}>{team.squad.map((p) => <li key={p.id}><label className={styles.check}><input type="checkbox" checked={chosen.includes(p.id)} disabled={!chosen.includes(p.id) && chosen.length === 11} onChange={() => toggle(p.id)} />{chosen.includes(p.id) && <strong>{chosen.indexOf(p.id) + 1}.</strong>} {p.fullName}</label></li>)}</ul>
          <button type="button" className={styles.primary} disabled={busy || chosen.length !== 11 || chosen.join() === saved.join()} onClick={() => onSave(chosen)}>Save playing XI</button>
        </>
      )}
    </section>
  );
}
function Officials({ saved, busy, onSave }) {
  return (
    <section className={styles.panel}>
      <h2>Officials (optional)</h2>
      <ul>{saved.map((o, i) => <li key={`${o.name}${i}`}>{o.name}, {o.role.replace(/_/g, ' ').toLowerCase()} <button type="button" disabled={busy} onClick={() => onSave(saved.filter((_, j) => j !== i))}>Remove</button></li>)}</ul>
      <SimpleForm submit="Add official" busy={busy} onSubmit={(input) => onSave([...saved, input])} fields={[{ name: 'name', label: 'Name', required: true, minLength: 2 }, { name: 'role', label: 'Role', required: true, options: [['UMPIRE', 'Umpire'], ['THIRD_UMPIRE', 'Third umpire'], ['MATCH_REFEREE', 'Match referee'], ['OTHER', 'Other']] }]} />
    </section>
  );
}

export function Operators() {
  const [filters, set] = useFilters([]);
  const action = useAction();
  const STATE = { UNAVAILABLE: 'Suspended', ASSIGNED: 'Assigned', AVAILABLE: 'Available' };
  return (
    <>
      <h1>Your Scoring Operators</h1>
      <details className={styles.panel}><summary>Create an operator</summary><SimpleForm submit="Create operator" busy={action.busy} onSubmit={(input) => action.run('POST', '/admin/operators', input, 'Operator created. Give them the password privately.')} fields={[{ name: 'displayName', label: 'Name', required: true, minLength: 2 }, { name: 'email', label: 'Email', type: 'email', required: true, autoComplete: 'off' }, { name: 'password', label: 'First password (at least 12 characters)', type: 'password', required: true, minLength: 12, autoComplete: 'new-password' }]} /></details>
      <Outcome action={action} />
      <Async query={useApi(withParams('/admin/operators', filters))}>
        {(data) => <><DataTable rows={data.items} empty="No operators yet." columns={[['Name', (o) => o.displayName], ['Email', (o) => o.email], ['State', (o) => STATE[o.availability]], ['Open matches', (o) => o.openAssignments], ['Actions', (o) => (o.status === 'ACTIVE' ? <ConfirmButton question={`Suspend ${o.displayName}?`} confirmText="Suspend" disabled={action.busy} danger onConfirm={() => action.run('PATCH', `/admin/operators/${o.id}`, { status: 'SUSPENDED' }, 'Suspended and signed out.')}>Suspend</ConfirmButton> : <button type="button" disabled={action.busy} onClick={() => action.run('PATCH', `/admin/operators/${o.id}`, { status: 'ACTIVE' }, 'Active again.')}>Reactivate</button>)]]} /><Pages data={data} set={set} /></>}
      </Async>
    </>
  );
}
export const Live = () => <><h1>Live monitoring</h1><p>Scores appear here as your operators enter them.</p><LiveMonitor path="/admin-views/matches" /></>;

export function Analytics() {
  const [filters, set] = useFilters(['tournament']);
  const tournaments = useOptions('tournaments');
  const id = filters.tournament || tournaments[0]?.[0];
  const query = useApi(`/admin-views/tournaments/${id}/analytics`, { enabled: Boolean(id) });
  return (
    <>
      <h1>Tournament and player analytics</h1>
      {!id ? <p className={styles.empty}>Create a tournament first.</p> : (
        <>
          <Filter label="Tournament" all="Choose" value={id} onChange={(v) => set('tournament', v)} options={tournaments} />
          <Async query={query}>
            {(a) => (
              <>
                <Stats items={[['Matches', a.totals.matches], ['Finished', a.totals.finished], ['Runs', a.totals.runs], ['Wickets', a.totals.wickets]]} />
                {a.matches.length > 0 && <><h2>Runs in each match</h2><Suspense fallback={null}><Bars data={a.matches.map((m, i) => ({ ...m, match: `Match ${i + 1}` }))} x="match" series={[['runsA', 'First team'], ['runsB', 'Second team']]} label="Runs scored by each side in every finished match" /></Suspense><DataTable rows={a.matches.map((m, i) => ({ ...m, n: i + 1 }))} columns={[['Match', (m) => m.n], ['First team', (m) => `${m.teamA} ${m.runsA}`], ['Second team', (m) => `${m.teamB} ${m.runsB}`]]} empty="" /></>}
                <DataTable caption="Points table" rows={a.table} rowKey={(r) => r.team.id} empty="No teams yet." columns={[['Team', (r) => r.team.name], ['Played', (r) => r.played], ['Won', (r) => r.won], ['Lost', (r) => r.lost], ['Run rate', (r) => r.netRunRate.toFixed(3)], ['Points', (r) => r.points]]} />
                <DataTable caption="Most runs" rows={a.batters} empty="No runs in finished matches yet." columns={[['Player', (p) => p.fullName], ['Team', (p) => p.team?.name ?? '–'], ['Runs', (p) => p.runs]]} />
                <DataTable caption="Most wickets" rows={a.bowlers} empty="No wickets in finished matches yet." columns={[['Player', (p) => p.fullName], ['Team', (p) => p.team?.name ?? '–'], ['Wickets', (p) => p.wickets]]} />
              </>
            )}
          </Async>
        </>
      )}
    </>
  );
}
/** AI insights about the Admin's own matches that have started. */
export function Insights() {
  const [filters, set] = useFilters(['match']);
  const matches = useApi('/admin-views/matches?pageSize=50');
  return (
    <>
      <h1>AI insights</h1>
      <p>Written by AI from the official figures. They never change a score.</p>
      <Async query={matches}>
        {({ items }) => {
          const started = items.filter((m) => m.innings.length > 0);
          if (started.length === 0) return <p className={styles.empty}>Insights are available once a match has started.</p>;
          const id = filters.match || started[0].id;
          return <><Filter label="Match" all="Choose" value={id} onChange={(v) => set('match', v)} options={started.map((m) => [m.id, `${m.teamA.name} v ${m.teamB.name}, ${formatTime(m.scheduledStart)}`])} /><MatchInsights key={id} matchId={id} version={0} /></>;
        }}
      </Async>
    </>
  );
}
