import { useState } from 'react';
import { buildEvent, deliveryRule, dismissalName } from './event.js';
import { Choice, ConfirmButton, PlayerSelect } from './fields.jsx';
import styles from './scoring.module.css';

const DELIVERIES = [['LEGAL', 'Normal'], ['WIDE', 'Wide'], ['NO_BALL', 'No-ball'], ['BYE', 'Bye'], ['LEG_BYE', 'Leg bye']];
const SOURCES = [['BAT', 'Off the bat'], ['BYE', 'Byes'], ['LEG_BYE', 'Leg byes']];
const NO_FURTHER_RUNS = { WIDE: 'Wide only', NO_BALL: 'No-ball only' };

/** The one-tap choices for a kind of delivery. */
function runButtons(delivery, runSource) {
  const offBat = delivery === 'LEGAL' || (delivery === 'NO_BALL' && runSource === 'BAT');
  const needsRun = delivery === 'BYE' || delivery === 'LEG_BYE';
  const buttons = [0, 1, 2, 3].filter((runs) => runs > 0 || !needsRun).map((runs) => ({ runs, boundary: false }));
  buttons.push({ runs: 4, boundary: true });
  if (offBat) buttons.push({ runs: 6, boundary: true });
  return buttons.map((b) => {
    const text = b.boundary ? { 4: 'Four', 6: 'Six' }[b.runs] : String(b.runs);
    if (!NO_FURTHER_RUNS[delivery]) return { ...b, text: b.runs === 0 ? 'Dot' : text };
    return { ...b, text: b.runs === 0 ? NO_FURTHER_RUNS[delivery] : `+ ${text}` };
  });
}

/**
 * Scoring controls for the next ball. Everything offered here comes from the server's view of the match. Mounted again for
 * every new version of the innings, so no choice from the last ball is carried over by accident.
 */
export default function DeliveryPad({ innings, next, dismissals, names, openers, busy, onScore, onClose }) {
  const [batterId, setBatter] = useState(innings.strikerId ?? openers?.strikerId ?? '');
  const [nonStrikerId, setNonStriker] = useState(innings.nonStrikerId ?? openers?.nonStrikerId ?? '');
  const [bowlerId, setBowler] = useState(next.newOver ? openers?.bowlerId ?? '' : innings.currentBowlerId);
  const [replacing, setReplacing] = useState(false);
  const [delivery, setDelivery] = useState('LEGAL');
  const [runSource, setSource] = useState('BAT');
  const [mode, setMode] = useState('runs'); // runs | wicket | other | between
  const list = (ids) => ids.map((id) => ({ id, name: names.get(id) }));
  const players = { batterId, nonStrikerId, bowlerId, bowlerReplaced: replacing };
  const chosen = batterId && nonStrikerId && bowlerId && batterId !== nonStrikerId;
  const score = (form) => onScore(buildEvent({ ...players, delivery, runSource, ...form }));
  const between = (event) => onScore({ kind: 'NON_BALL', batterId, nonStrikerId, bowlerId, ...event });

  return (
    <section className={styles.panel} aria-label="Score the next ball">
      {(!innings.strikerId || !innings.nonStrikerId || next.newOver || replacing) && (
        <div className={styles.fields}>
          {!innings.strikerId && <PlayerSelect label="Batter on strike" value={batterId} onChange={setBatter} players={list(next.batters.filter((id) => id !== nonStrikerId))} required />}
          {!innings.nonStrikerId && <PlayerSelect label="Batter at the other end" value={nonStrikerId} onChange={setNonStriker} players={list(next.batters.filter((id) => id !== batterId))} required />}
          {(next.newOver || replacing) && <PlayerSelect label={replacing ? 'Bowler finishing the over' : 'Bowler for this over'} value={bowlerId} onChange={setBowler} players={list(next.bowlers)} required />}
        </div>
      )}

      <Choice label="What to record" value={mode} onChange={setMode} options={[['runs', 'Runs'], ['wicket', 'Wicket'], ['other', 'Other runs'], ['between', 'Between balls']]} />
      {mode !== 'between' && (
        <>
          <Choice label="Kind of delivery" value={delivery} onChange={setDelivery} options={DELIVERIES} />
          {delivery === 'NO_BALL' && <Choice label="Where the runs came from" value={runSource} onChange={setSource} options={SOURCES} />}
        </>
      )}
      {!chosen && <p role="status" className={styles.hint}>Choose the players above to open the controls.</p>}

      <fieldset disabled={busy || !chosen} className={styles.controls}>
        <legend className={styles.srOnly}>Scoring controls</legend>
        {mode === 'runs' && (
          <div className={styles.runs}>
            {runButtons(delivery, runSource).map((b) => (
              <button key={b.text} type="button" className={b.boundary ? styles.boundary : undefined} onClick={() => score({ runs: b.runs, boundary: b.boundary })}>{b.text}</button>
            ))}
          </div>
        )}
        {mode === 'wicket' && <WicketForm key={delivery} types={next.dismissals[deliveryRule(delivery)]} details={dismissals} names={names} players={players} fielders={list(next.fielders)} onSubmit={score} />}
        {mode === 'other' && <OtherRuns onSubmit={score} />}
        {mode === 'between' && <BetweenBalls innings={innings} names={names} players={players} fielders={list(next.fielders)} onSubmit={between} />}
      </fieldset>

      {!next.newOver && !replacing && mode !== 'between' && (
        <button type="button" className={styles.link} onClick={() => { setReplacing(true); setBowler(''); }}>The bowler cannot finish this over</button>
      )}
      {replacing && <button type="button" className={styles.link} onClick={() => { setReplacing(false); setBowler(innings.currentBowlerId); }}>Keep the same bowler</button>}
      {innings.needsBatter && (
        <ConfirmButton question="End the innings because no other player can bat?" confirmText="End the innings" disabled={busy} onConfirm={onClose} danger quiet>No other player can bat</ConfirmButton>
      )}
    </section>
  );
}

function WicketForm({ types, details, names, players, fielders, onSubmit }) {
  const [dismissalType, setType] = useState(types[0]);
  const [out, setOut] = useState('striker');
  const [fielderId, setFielder] = useState('');
  const [runs, setRuns] = useState(0);
  const [crossed, setCrossed] = useState('no');
  const rule = details[dismissalType];
  const submit = () => onSubmit({
    dismissalType, out: rule.who === 'either' ? out : 'striker', fielderId: rule.fielder ? fielderId : '',
    runs: rule.runs ? runs : 0, crossings: rule.runs ? Number(runs) + (crossed === 'yes' ? 1 : 0) : '',
  });
  return (
    <div className={styles.stack}>
      <Choice label="How out" value={dismissalType} onChange={setType} options={types.map((t) => [t, dismissalName(t)])} />
      {rule.who === 'either' && <Choice label="Who is out" value={out} onChange={setOut} options={[['striker', names.get(players.batterId)], ['nonStriker', names.get(players.nonStrikerId)]]} />}
      <div className={styles.fields}>
        {rule.fielder && <PlayerSelect label={dismissalType === 'STUMPED' ? 'Wicket-keeper' : 'Fielder'} value={fielderId} onChange={setFielder} players={fielders} placeholder="Substitute or not known" />}
        {rule.runs && (
          <label className={styles.field}>Completed runs
            <input type="number" min="0" max="6" value={runs} onChange={(e) => setRuns(e.target.value)} />
          </label>
        )}
      </div>
      {rule.runs && (
        <div>
          <p className={styles.hint}>Had the batters crossed on the run they did not complete?</p>
          <Choice label="Had they crossed" value={crossed} onChange={setCrossed} options={[['no', 'No'], ['yes', 'Yes']]} />
        </div>
      )}
      <button type="button" className={styles.danger} onClick={submit}>
        Record wicket: {names.get(rule.who === 'either' && out === 'nonStriker' ? players.nonStrikerId : players.batterId)} {dismissalName(dismissalType).toLowerCase()}
      </button>
    </div>
  );
}

function OtherRuns({ onSubmit }) {
  const [runs, setRuns] = useState(4);
  const [boundary, setBoundary] = useState(false);
  const [crossings, setCrossings] = useState('');
  return (
    <div className={styles.stack}>
      <p className={styles.hint}>For runs that were all run, overthrows and short runs. A wide or no-ball adds its own run.</p>
      <div className={styles.fields}>
        <label className={styles.field}>Runs<input type="number" min="0" max="10" value={runs} onChange={(e) => setRuns(e.target.value)} /></label>
        <label className={styles.field}>Times the batters crossed (leave empty unless unusual)<input type="number" min="0" max="12" value={crossings} onChange={(e) => setCrossings(e.target.value)} /></label>
      </div>
      <label className={styles.check}><input type="checkbox" checked={boundary} onChange={(e) => setBoundary(e.target.checked)} /> The ball reached the boundary</label>
      <button type="button" className={styles.primary} onClick={() => onSubmit({ runs, boundary, crossings })}>Record {runs} runs</button>
    </div>
  );
}

function BetweenBalls({ innings, names, players, fielders, onSubmit }) {
  const [what, setWhat] = useState('PENALTY');
  const [side, setSide] = useState('batting');
  const [out, setOut] = useState('striker');
  const [fielderId, setFielder] = useState('');
  // Only a batter who has not reached the crease yet can be timed out.
  const incoming = [!innings.strikerId && 'striker', !innings.nonStrikerId && 'nonStriker'].filter(Boolean);
  const options = [['PENALTY', 'Penalty runs'], ['RETIRED_NOT_OUT', 'Retired hurt'], ['RETIRED_OUT', 'Retired out'], ['RUN_OUT', 'Non-striker run out']];
  if (incoming.length > 0) options.push(['TIMED_OUT', 'Timed out']);
  const idOf = (end) => (end === 'striker' ? players.batterId : players.nonStrikerId);
  const ends = what === 'TIMED_OUT' ? incoming : ['striker', 'nonStriker'];
  const end = what === 'RUN_OUT' ? 'nonStriker' : ends.includes(out) ? out : ends[0];
  const submit = () => onSubmit(what === 'PENALTY'
    ? { extraType: 'PENALTY', extraRuns: 5, penaltyToBowling: side === 'bowling' }
    : { dismissalType: what, dismissedPlayerId: idOf(end), ...(what === 'RUN_OUT' && fielderId ? { fielderId } : {}) });
  return (
    <div className={styles.stack}>
      <Choice label="What happened" value={what} onChange={setWhat} options={options} />
      {what === 'PENALTY' && <Choice label="Awarded to" value={side} onChange={setSide} options={[['batting', 'Batting side'], ['bowling', 'Bowling side']]} />}
      {what !== 'PENALTY' && what !== 'RUN_OUT' && <Choice label="Which batter" value={end} onChange={setOut} options={ends.map((e) => [e, names.get(idOf(e))])} />}
      {what === 'RUN_OUT' && <PlayerSelect label="Fielder" value={fielderId} onChange={setFielder} players={fielders} placeholder="Substitute or not known" />}
      <button type="button" className={styles.primary} onClick={submit}>{what === 'PENALTY' ? `Award 5 penalty runs to the ${side} side` : `Record: ${names.get(idOf(end))} ${dismissalName(what).toLowerCase()}`}</button>
    </div>
  );
}
