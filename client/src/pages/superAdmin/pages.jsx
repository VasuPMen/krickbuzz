import { lazy, Suspense } from 'react';
import { useAction, useApi, withParams } from '../../hooks/useApi.js';
import { Async, DataTable, Filter, Outcome, Pages, SearchBox, SimpleForm, Stats, useFilters } from '../../components/dashboard/ui.jsx';
import { LiveMonitor, MATCH_STATUS, TOURNAMENT_STATUS, matchColumns } from '../../components/dashboard/shared.jsx';
import { ConfirmButton } from '../../components/scoring/fields.jsx';
import { formatDates, formatTime } from '../../components/public/shared.jsx';
import styles from '../../components/dashboard/dashboard.module.css';

const Bars = lazy(() => import('../../components/charts/charts.jsx').then((m) => ({ default: m.Bars })));
const ROLES = { SUPER_ADMIN: 'Super Admin', ADMIN: 'Admin', SCORING_OPERATOR: 'Scoring Operator', USER: 'User' };

export function Overview() {
  return (
    <>
      <h1>Platform overview</h1>
      <Async query={useApi('/super-admin/overview', { every: 30_000 })}>
        {(o) => <Stats items={[['Admins', o.accounts.admins], ['Operators', o.accounts.scoringOperators], ['Users', o.accounts.users], ['Suspended', o.accounts.suspended], ['Active sessions', o.activeSessions], ['Matches', o.platform.matches]]} />}
      </Async>
      <h2>Live now</h2>
      <LiveMonitor path="/super-admin-views/matches" />
    </>
  );
}

function AccountTable({ role }) {
  const [filters, set] = useFilters(['search', 'status', 'role']);
  const list = useApi(withParams('/super-admin/users', { ...filters, role: role ?? filters.role }));
  const action = useAction();
  const change = (u, status) => action.run('PATCH', `/super-admin/users/${u.id}`, { status }, status === 'ACTIVE' ? `${u.displayName} can sign in again.` : `${u.displayName} is suspended and signed out.`);
  return (
    <>
      <div className={styles.filters}>
        <SearchBox key={filters.search} value={filters.search} onSearch={(v) => set('search', v)} label="Search name or email" />
        <Filter label="Status" value={filters.status} onChange={(v) => set('status', v)} options={[['ACTIVE', 'Active'], ['SUSPENDED', 'Suspended']]} />
        {!role && <Filter label="Role" value={filters.role} onChange={(v) => set('role', v)} options={Object.entries(ROLES)} />}
      </div>
      <Outcome action={action} />
      <Async query={list}>
        {(data) => (
          <>
            <DataTable rows={data.items} empty="No accounts match." columns={[
              ['Name', (u) => u.displayName], ['Email', (u) => u.email], ['Role', (u) => ROLES[u.role]], ['Status', (u) => (u.status === 'ACTIVE' ? 'Active' : 'Suspended')],
              ['Actions', (u) => (u.role === 'SUPER_ADMIN' ? 'Protected' : (
                <div className={styles.filters}>
                  {u.status === 'ACTIVE'
                    ? <ConfirmButton question={`Suspend ${u.displayName}?`} confirmText="Suspend" disabled={action.busy} onConfirm={() => change(u, 'SUSPENDED')} danger>Suspend</ConfirmButton>
                    : <button type="button" disabled={action.busy} onClick={() => change(u, 'ACTIVE')}>Reactivate</button>}
                  <button type="button" disabled={action.busy} onClick={() => action.run('POST', `/super-admin/users/${u.id}/revoke-sessions`, undefined, `${u.displayName} was signed out everywhere.`)}>Sign out everywhere</button>
                </div>
              ))],
            ]} />
            <Pages data={data} set={set} />
          </>
        )}
      </Async>
    </>
  );
}
export function Admins() {
  const action = useAction();
  return (
    <>
      <h1>Admins</h1>
      <details className={styles.panel}>
        <summary>Create an Admin</summary>
        <SimpleForm submit="Create Admin" busy={action.busy} onSubmit={(input) => action.run('POST', '/super-admin/admins', input, 'Admin created. Give them the password privately.')} fields={[
          { name: 'displayName', label: 'Name', required: true, minLength: 2, maxLength: 60 }, { name: 'email', label: 'Email', type: 'email', required: true, autoComplete: 'off' }, { name: 'password', label: 'First password (at least 12 characters)', type: 'password', required: true, minLength: 12, autoComplete: 'new-password' }]} />
        <Outcome action={action} />
      </details>
      <AccountTable role="ADMIN" />
    </>
  );
}
export const Accounts = () => <><h1>Accounts</h1><AccountTable /></>;

export function Roles() {
  return (
    <>
      <h1>Roles and permissions</h1>
      <p>The platform has exactly four roles. The server enforces what each may do, so the rules are shown here and cannot be edited.</p>
      <Async query={useApi('/super-admin-views/roles')}>
        {({ items }) => <ul className={styles.cards}>{items.map((r) => <li key={r.role} className={styles.card}><h2>{ROLES[r.role]}</h2><p className={styles.meta}>{r.accounts} accounts, {r.suspended} suspended</p><ul>{r.rules.map((rule) => <li key={rule}>{rule}</li>)}</ul></li>)}</ul>}
      </Async>
    </>
  );
}
export function Statistics() {
  return (
    <>
      <h1>Platform statistics</h1>
      <Async query={useApi('/super-admin/overview')}>
        {({ platform, accounts }) => {
          const rows = [['Tournaments', platform.tournaments], ['Teams', platform.teams], ['Players', platform.players], ['Matches', platform.matches], ['Admins', accounts.admins], ['Operators', accounts.scoringOperators], ['Users', accounts.users]].map(([name, count]) => ({ name, count }));
          return <><Suspense fallback={null}><Bars data={rows} x="name" series={[['count', 'Count']]} label="Number of records of each kind" /></Suspense><DataTable rows={rows} rowKey={(r) => r.name} columns={[['Kind', (r) => r.name], ['Count', (r) => r.count]]} empty="" /></>;
        }}
      </Async>
    </>
  );
}
export function Tournaments() {
  const [filters, set] = useFilters(['status']);
  return (
    <>
      <h1>Tournament monitoring</h1>
      <Filter label="Status" value={filters.status} onChange={(v) => set('status', v)} options={Object.entries(TOURNAMENT_STATUS)} />
      <Async query={useApi(withParams('/super-admin-views/tournaments', filters))}>
        {(data) => <><DataTable rows={data.items} empty="No tournaments." columns={[['Name', (t) => t.name], ['Format', (t) => t.format], ['Status', (t) => TOURNAMENT_STATUS[t.status]], ['Dates', (t) => formatDates(t.startDate, t.endDate)], ['Teams', (t) => t._count.teams], ['Matches', (t) => t._count.matches], ['Admin', (t) => t.createdBy.displayName]]} /><Pages data={data} set={set} /></>}
      </Async>
    </>
  );
}
export function Matches() {
  const [filters, set] = useFilters(['status']);
  return (
    <>
      <h1>Match monitoring</h1>
      <LiveMonitor path="/super-admin-views/matches" />
      <Filter label="Status" value={filters.status} onChange={(v) => set('status', v)} options={Object.entries(MATCH_STATUS)} />
      <Async query={useApi(withParams('/super-admin-views/matches', filters), { every: 30_000 })}>
        {(data) => <><DataTable rows={data.items} empty="No matches." columns={[...matchColumns((m) => `/matches/${m.id}`), ['Admin', (m) => m.createdBy.displayName]]} /><Pages data={data} set={set} /></>}
      </Async>
    </>
  );
}
export function Operators() {
  const [filters, set] = useFilters([]);
  return <><h1>Operator monitoring</h1><Async query={useApi(withParams('/super-admin/operators', filters))}>{(data) => <><DataTable rows={data.items} empty="No operators yet." columns={[['Name', (o) => o.displayName], ['Email', (o) => o.email], ['Status', (o) => (o.status === 'ACTIVE' ? 'Active' : 'Suspended')], ['Assigned matches', (o) => o.activeAssignments]]} /><Pages data={data} set={set} /></>}</Async></>;
}
export function Audit() {
  const [filters, set] = useFilters(['result', 'search']);
  return (
    <>
      <h1>Audit logs</h1>
      <div className={styles.filters}>
        <SearchBox key={filters.search} value={filters.search} onSearch={(v) => set('search', v.toUpperCase().replace(/\s+/g, '_'))} label="Exact action, such as AUTH_LOGIN" />
        <Filter label="Result" value={filters.result} onChange={(v) => set('result', v)} options={[['SUCCESS', 'Success'], ['FAILURE', 'Failure'], ['DENIED', 'Denied']]} />
      </div>
      <Async query={useApi(withParams('/super-admin/audit-logs', { page: filters.page, result: filters.result, action: filters.search }))}>
        {(data) => <><DataTable rows={data.items} empty="No records match." columns={[['Time', (a) => formatTime(a.createdAt)], ['Action', (a) => a.action], ['Result', (a) => a.result], ['Target', (a) => a.targetType], ['Details', (a) => (a.before || a.after ? <details><summary>Show</summary><pre className={styles.code}>{JSON.stringify({ before: a.before, after: a.after }, null, 1)}</pre></details> : '–')]]} /><Pages data={data} set={set} /></>}
      </Async>
    </>
  );
}
export function Health() {
  const health = useApi('/super-admin/system-health', { every: 15_000 });
  const TEXT = { up: 'Connected', down: 'Not reachable', not_configured: 'Not configured' };
  // The report also comes with a 503 when a part is down.
  const report = health.error?.payload?.checks ? health.error.payload : health.data;
  return (
    <>
      <h1>System health</h1>
      {report ? (
        <>
          {report.status !== 'ok' && <p role="alert" className={styles.warning}>Part of the platform is not available. Without Redis, live updates are slower but scores are safe.</p>}
          <Stats items={[['Database', TEXT[report.checks.database.status]], ['Redis', TEXT[report.checks.redis.status]], ['Server running for', `${Math.floor(report.liveness.uptimeSeconds / 60)} min`]]} />
        </>
      ) : <Async query={health}>{() => null}</Async>}
    </>
  );
}
export function Configuration() {
  const action = useAction();
  const save = ({ key, value }) => {
    let parsed = value;
    try { parsed = JSON.parse(value); } catch { /* Plain text is a valid value. */ }
    return action.run('PUT', `/super-admin/configuration/${encodeURIComponent(key)}`, { value: parsed });
  };
  return (
    <>
      <h1>Platform configuration</h1>
      <p>Never store passwords or keys here.</p>
      <SimpleForm submit="Save setting" busy={action.busy} onSubmit={save} fields={[{ name: 'key', label: 'Key, such as site.notice', required: true, pattern: '[a-z][a-z0-9_.]{2,63}' }, { name: 'value', label: 'Value', required: true, maxLength: 4000 }]} />
      <Outcome action={action} />
      <Async query={useApi('/super-admin/configuration')}>{({ items }) => <DataTable rows={items} rowKey={(c) => c.key} empty="No settings yet." columns={[['Key', (c) => c.key], ['Value', (c) => JSON.stringify(c.value)], ['Changed', (c) => formatTime(c.updatedAt)]]} />}</Async>
    </>
  );
}
