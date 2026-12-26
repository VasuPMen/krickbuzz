import { useState } from 'react';
import { useInningsHistory } from '../../hooks/useScoring.js';
import { buildEvent, deliveryRule, dismissalName, formFromEvent } from './event.js';
import { PlayerSelect } from './fields.jsx';
import styles from './scoring.module.css';

const STATUS = { CORRECTED: 'Corrected', REVERSAL: 'Removed' };

/** Commentary and full history of an innings. Corrections are collected first, then saved together with one reason. */
export default function HistoryPanel({ match, innings, busy, conflict, onCorrect }) {
  const history = useInningsHistory(match.matchId, innings.inningsId, innings.version);
  const [draft, setDraft] = useState({});
  const [editing, setEditing] = useState(null);
  const [reason, setReason] = useState('');
  const open = match.status === 'LIVE' || match.status === 'INNINGS_BREAK';
  const count = Object.keys(draft).length;
  const plan = (id, change) => { setDraft((d) => ({ ...d, [id]: change })); setEditing(null); };
  const drop = (id) => setDraft(({ [id]: _, ...rest }) => rest);

  async function save(event) {
    event.preventDefault();
    const corrections = Object.entries(draft).map(([deliveryId, change]) => ({ deliveryId, ...change }));
    if (await onCorrect({ innings, corrections, reason })) {
      setDraft({});
      setReason('');
    }
  }

  if (history.isPending) return <p role="status">Loading the history...</p>;
  if (history.isError) return <p role="alert">The history could not be loaded.</p>;

  return (
    <div>
      {count > 0 && (
        <form className={styles.draft} onSubmit={save}>
          <strong>{count} {count === 1 ? 'correction' : 'corrections'} not saved yet</strong>
          <label className={styles.field}>Reason<input value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} maxLength={500} required placeholder="What was recorded wrongly?" /></label>
          <div className={styles.row}>
            <button type="submit" className={styles.primary} disabled={busy || reason.trim().length < 3}>Save corrections</button>
            <button type="button" onClick={() => setDraft({})}>Discard</button>
          </div>
        </form>
      )}
      {history.data.items.length === 0 && <p>No balls recorded yet.</p>}
      <ol className={styles.history}>
        {history.data.items.map((item) => (
          <li key={item.id} className={item.status === 'CURRENT' ? undefined : styles.old}>
            <span className={styles.over}>{item.over ?? '–'}<small>#{item.sequence}</small></span>
            <span className={styles.ball}>{item.label}</span>
            <span className={styles.text}>
              {STATUS[item.status] && <em>{STATUS[item.status]}: </em>}{item.text}
              {item.reason && <small>Correction of #{item.correctsSequence}: {item.reason}</small>}
              {count > 0 && conflict === item.sequence && !draft[item.id] && <small className={styles.planned}>Needs correcting too</small>}
              {draft[item.id] && <small className={styles.planned}>{draft[item.id].action === 'REVERSE' ? 'Will be removed' : 'Will be changed'}</small>}
            </span>
            {open && item.status === 'CURRENT' && (
              <span className={styles.row}>
                {draft[item.id] ? <button type="button" onClick={() => drop(item.id)}>Undo</button> : (
                  <>
                    {item.event.kind === 'BALL' && <button type="button" onClick={() => setEditing(editing === item.id ? null : item.id)}>Change</button>}
                    <button type="button" onClick={() => plan(item.id, { action: 'REVERSE' })}>Remove</button>
                  </>
                )}
              </span>
            )}
            {editing === item.id && <EditBall match={match} innings={innings} event={item.event} onCancel={() => setEditing(null)} onSave={(event) => plan(item.id, { action: 'REPLACE', event })} />}
          </li>
        ))}
      </ol>
    </div>
  );
}

function EditBall({ match, innings, event, onSave, onCancel }) {
  const [form, setForm] = useState(() => formFromEvent(event));
  const set = (field) => (value) => setForm((f) => ({ ...f, [field]: value }));
  const batting = match.teams.find((t) => t.id === innings.battingTeamId).players;
  const bowling = match.teams.find((t) => t.id !== innings.battingTeamId).players;
  const types = Object.entries(match.dismissals).filter(([, d]) => d.kind.includes('BALL') && d.on.includes(deliveryRule(form.delivery))).map(([t]) => t);
  const rule = match.dismissals[form.dismissalType];
  const select = (field, label, options) => (
    <label className={styles.field}>{label}
      <select value={form[field]} onChange={(e) => set(field)(e.target.value)}>{options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
    </label>
  );
  return (
    <form className={styles.edit} onSubmit={(e) => { e.preventDefault(); onSave(buildEvent({ ...form, crossings: rule && !rule.runs ? '' : form.crossings })); }}>
      <div className={styles.fields}>
        <PlayerSelect label="On strike" value={form.batterId} onChange={set('batterId')} players={batting} required />
        <PlayerSelect label="Non-striker" value={form.nonStrikerId} onChange={set('nonStrikerId')} players={batting} required />
        <PlayerSelect label="Bowler" value={form.bowlerId} onChange={set('bowlerId')} players={bowling} required />
        {select('delivery', 'Delivery', [['LEGAL', 'Normal'], ['WIDE', 'Wide'], ['NO_BALL', 'No-ball'], ['BYE', 'Bye'], ['LEG_BYE', 'Leg bye']])}
        <label className={styles.field}>{form.delivery === 'WIDE' || form.delivery === 'NO_BALL' ? 'Runs besides the extra' : 'Runs'}
          <input type="number" min="0" max="10" value={form.runs} onChange={(e) => set('runs')(e.target.value)} required />
        </label>
        {form.delivery === 'NO_BALL' && select('runSource', 'Runs came from', [['BAT', 'The bat'], ['BYE', 'Byes'], ['LEG_BYE', 'Leg byes']])}
        {select('dismissalType', 'Wicket', [['', 'None'], ...types.map((t) => [t, dismissalName(t)])])}
        {rule?.who === 'either' && select('out', 'Who is out', [['striker', 'On strike'], ['nonStriker', 'Non-striker']])}
        {rule?.fielder && <PlayerSelect label="Fielder" value={form.fielderId} onChange={set('fielderId')} players={bowling} placeholder="Substitute or not known" />}
        <label className={styles.field}>Times the batters crossed
          <input type="number" min="0" max="12" value={form.crossings} onChange={(e) => set('crossings')(e.target.value)} placeholder="Same as the runs" required={Boolean(rule?.runs)} />
        </label>
      </div>
      <label className={styles.check}><input type="checkbox" checked={form.boundary} onChange={(e) => set('boundary')(e.target.checked)} /> The ball reached the boundary</label>
      <div className={styles.row}>
        <button type="submit" className={styles.primary}>Add to corrections</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
