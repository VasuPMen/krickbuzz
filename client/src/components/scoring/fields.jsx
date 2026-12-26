import { useState } from 'react';
import styles from './scoring.module.css';

export function PlayerSelect({ label, value, onChange, players, placeholder = 'Choose a player', required = false }) {
  return (
    <label className={styles.field}>
      {label}
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value)} required={required}>
        <option value="">{placeholder}</option>
        {players.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
  );
}

/** A row of choices where exactly one is active. */
export function Choice({ label, value, onChange, options }) {
  return (
    <div role="group" aria-label={label} className={styles.choice}>
      {options.map(([key, text]) => (
        <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>
      ))}
    </div>
  );
}

/** A button that asks once more before doing something that is hard to undo. */
export function ConfirmButton({ children, question, confirmText, onConfirm, disabled, danger = false, quiet = false }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return <button type="button" className={quiet ? styles.link : danger ? styles.danger : styles.primary} disabled={disabled} onClick={() => setAsking(true)}>{children}</button>;
  }
  return (
    <div className={styles.confirm} role="group" aria-label={question}>
      <span>{question}</span>
      <button type="button" className={danger ? styles.danger : styles.primary} disabled={disabled} onClick={() => { setAsking(false); onConfirm(); }}>{confirmText}</button>
      <button type="button" onClick={() => setAsking(false)}>Go back</button>
    </div>
  );
}
