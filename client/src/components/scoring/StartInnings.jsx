import { useState } from 'react';
import { PlayerSelect } from './fields.jsx';
import styles from './scoring.module.css';

const CHECKS = {
  playingXI: ['Both playing XIs have 11 players', 'A playing XI is missing'],
  toss: ['Toss recorded', 'The toss is not recorded'],
  markedReady: ['Marked ready by the Admin', 'The Admin has not marked the match ready'],
};

export function Readiness({ readiness }) {
  return (
    <section className={styles.panel}>
      <h2>Match readiness</h2>
      <ul className={styles.checks}>
        {Object.entries(readiness.checks).map(([key, ok]) => (
          <li key={key} className={ok ? styles.ok : styles.missing}>{ok ? '✓' : '✗'} {CHECKS[key][ok ? 0 : 1]}</li>
        ))}
      </ul>
      {!readiness.ready && <p>Your Admin sets these up. Scoring opens when every check passes.</p>}
    </section>
  );
}

export default function StartInnings({ match, busy, onStart }) {
  const { number, battingTeamId, bowlingTeamId } = match.startNext;
  const batting = match.teams.find((t) => t.id === battingTeamId);
  const bowling = match.teams.find((t) => t.id === bowlingTeamId);
  const [strikerId, setStriker] = useState(batting.players[0]?.id ?? '');
  const [nonStrikerId, setNonStriker] = useState(batting.players[1]?.id ?? '');
  const [bowlerId, setBowler] = useState('');
  const ready = strikerId && nonStrikerId && bowlerId && strikerId !== nonStrikerId;

  return (
    <form className={styles.panel} onSubmit={(e) => { e.preventDefault(); onStart({ strikerId, nonStrikerId, bowlerId }); }}>
      <h2>{number === 1 ? 'Start the match' : 'Start the second innings'}</h2>
      <p>{batting.name} bat, {bowling.name} bowl.</p>
      <div className={styles.fields}>
        <PlayerSelect label="Opening batter on strike" value={strikerId} onChange={setStriker} players={batting.players.filter((p) => p.id !== nonStrikerId)} required />
        <PlayerSelect label="Other opening batter" value={nonStrikerId} onChange={setNonStriker} players={batting.players.filter((p) => p.id !== strikerId)} required />
        <PlayerSelect label="Opening bowler" value={bowlerId} onChange={setBowler} players={bowling.players} required />
      </div>
      <button type="submit" className={styles.primary} disabled={busy || !ready}>{busy ? 'Starting...' : `Start innings ${number}`}</button>
    </form>
  );
}
