import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Pager } from '../public/shared.jsx';
import { errorText } from '../../hooks/useApi.js';
import styles from './dashboard.module.css';

/** Loading outline, error with a retry, or the data. */
export function Async({ query, children }) {
  if (query.data) return <>{query.isError && <p role="alert" className={styles.warning}>This may be out of date. {errorText(query.error)}</p>}{children(query.data)}</>;
  if (query.isPending) return <div role="status" aria-label="Loading" className={styles.skeleton}><span /><span /><span /></div>;
  return <div role="alert" className={styles.warning}><p>{query.error.status === 404 ? 'This was not found.' : errorText(query.error)}</p><button type="button" onClick={() => query.refetch()}>Try again</button></div>;
}

export const Stats = ({ items }) => <dl className={styles.stats}>{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;

/** columns: [heading, row => content] */
export function DataTable({ caption, columns, rows, empty, rowKey = (row) => row.id }) {
  if (rows.length === 0) return <p className={styles.empty}>{empty}</p>;
  return (
    <div className={styles.scroll}>
      <table>
        {caption && <caption>{caption}</caption>}
        <thead><tr>{columns.map(([heading]) => <th key={heading} scope="col">{heading}</th>)}</tr></thead>
        <tbody>{rows.map((row) => <tr key={rowKey(row)}>{columns.map(([heading, cell]) => <td key={heading} data-label={heading}>{cell(row)}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

/** Filters and page number kept in the address, so Back and reload keep them. */
export function useFilters(names) {
  const [params, setParams] = useSearchParams();
  const values = Object.fromEntries(names.map((name) => [name, params.get(name) ?? '']));
  const set = (name, value) => setParams((p) => { if (value) p.set(name, value); else p.delete(name); if (name !== 'page') p.delete('page'); return p; }, { replace: true });
  return [{ ...values, page: Math.max(1, Number.parseInt(params.get('page'), 10) || 1) }, set];
}
export const Pages = ({ data, set }) => <Pager data={data} onPage={(page) => set('page', String(page))} />;

export function SearchBox({ value, onSearch, label }) {
  const [text, setText] = useState(value);
  return (
    <form role="search" className={styles.filters} onSubmit={(e) => { e.preventDefault(); onSearch(text.trim()); }}>
      <input type="search" aria-label={label} placeholder={label} value={text} maxLength={60} onChange={(e) => setText(e.target.value)} />
      <button type="submit">Search</button>
    </form>
  );
}
export function Filter({ label, value, onChange, options, all = 'All' }) {
  return <label className={styles.field}>{label}<select value={value} onChange={(e) => onChange(e.target.value)}><option value="">{all}</option>{options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></label>;
}

export function Outcome({ action }) {
  if (action.busy) return <p role="status">Saving...</p>;
  if (action.error) return <p role="alert" className={styles.warning}>{action.error}</p>;
  return action.done ? <p role="status" className={styles.done}>{action.done}</p> : null;
}

/** fields: [{ name, label, type, options, required, ... }]. Empty optional fields are left out. */
export function SimpleForm({ fields, submit, onSubmit, busy, initial = {} }) {
  const blank = () => Object.fromEntries(fields.map((f) => [f.name, initial[f.name] ?? '']));
  const [values, setValues] = useState(blank);
  async function send(event) {
    event.preventDefault();
    const saved = await onSubmit(Object.fromEntries(Object.entries(values).filter(([, v]) => v !== '')));
    if (saved && Object.keys(initial).length === 0) setValues(blank());
  }
  return (
    <form className={styles.form} onSubmit={send}>
      {fields.map(({ name, label, options, type = 'text', fixed: _, ...rest }) => (
        <label key={name} className={styles.field}>{label}
          {options
            ? <select value={values[name]} onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))} {...rest}><option value="">Choose</option>{options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
            : <input type={type} value={values[name]} onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))} {...rest} />}
        </label>
      ))}
      <button type="submit" className={styles.primary} disabled={busy}>{submit}</button>
    </form>
  );
}
