import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useLiveMatch } from '../../hooks/useLiveMatch.js';
import { useScoringCommand, useScoringMatch } from '../../hooks/useScoring.js';
import { commandPath } from '../../services/scoringService.js';
import { newKey } from '../../components/scoring/event.js';
import { Choice, ConfirmButton } from '../../components/scoring/fields.jsx';
import DeliveryPad from '../../components/scoring/DeliveryPad.jsx';
import HistoryPanel from '../../components/scoring/HistoryPanel.jsx';
import ScoreHeader from '../../components/scoring/ScoreHeader.jsx';
import StartInnings, { Readiness } from '../../components/scoring/StartInnings.jsx';
import { Overs, Scorecard } from '../../components/scoring/Scorecard.jsx';
import styles from '../../components/scoring/scoring.module.css';

const END = {
  ALL_OUT: 'All out', OVERS_COMPLETE: 'All overs bowled', TARGET_REACHED: 'Target reached', NO_BATTER_AVAILABLE: 'No other player could bat',
  MATCH_ENDED: 'Match ended early',
};

/** The operator's workspace for one match. */
export default function ScoringPage() {
  const { matchId } = useParams();
  const query = useScoringMatch(matchId);
  if (query.isPending) return <p role="status">Loading the match...</p>;
  if (!query.data) {
    return (
      <section>
        <h1>{query.error.status === 403 ? 'Not your match' : 'The match could not be loaded'}</h1>
        <p role="alert">{query.error.message}</p>
        <Link to="/scoring">Back to your matches</Link>
      </section>
    );
  }
  return <Workspace key={matchId} match={query.data} offline={query.isError} />;
}

function Workspace({ match, offline }) {
  const { matchId } = match;
  const command = useScoringCommand(matchId);
  const queryClient = useQueryClient();
  // The score was changed from another screen: load it here too.
  useLiveMatch(matchId, ({ sequence }) => {
    if (sequence > match.version && !command.busy) queryClient.invalidateQueries({ queryKey: ['scoring'] });
  });
  const [openers, setOpeners] = useState(null);
  const [tab, setTab] = useState('history');
  const [shown, setShown] = useState(null);
  const names = useMemo(() => new Map(match.teams.flatMap((t) => t.players.map((p) => [p.id, p.name]))), [match.teams]);
  const current = match.innings.at(-1);
  const viewed = match.innings.find((i) => i.inningsId === shown) ?? current;
  // Nothing new may be sent while an earlier command is still unanswered.
  const busy = command.busy || Boolean(command.unconfirmed);
  const open = match.status === 'LIVE' && current.status === 'IN_PROGRESS';

  async function start(players) {
    setOpeners({ number: match.startNext.number, ...players });
    await command.send({ path: commandPath.startInnings(matchId), body: { expectedVersion: match.version, ...players } });
  }
  const score = (event) => command.send({
    path: commandPath.delivery(matchId, current.inningsId), body: { idempotencyKey: newKey(), expectedVersion: current.version, event },
  });
  const correct = ({ innings, corrections, reason }) => command.send({
    path: commandPath.correction(matchId, innings.inningsId), body: { idempotencyKey: newKey(), expectedVersion: innings.version, corrections, reason },
  });
  const completeInnings = (extra = {}) => command.send({
    path: commandPath.completeInnings(matchId, current.inningsId), body: { expectedVersion: current.version, ...extra },
  });

  return (
    <div className={styles.workspace}>
      <ScoreHeader match={match} names={names} />
      <Notice command={command} offline={offline} />

      {match.innings.length === 0 && ['SCHEDULED', 'READY'].includes(match.status) && <Readiness readiness={match.readiness} />}
      {match.startNext && match.readiness.checks.playingXI && match.readiness.checks.toss && (
        <StartInnings key={match.startNext.number} match={match} busy={busy} onStart={start} />
      )}
      {open && !current.complete && (
        <DeliveryPad
          key={`${current.inningsId}:${current.version}`} innings={current} next={match.next} dismissals={match.dismissals} names={names}
          openers={current.lastSequence === 0 && openers?.number === current.number ? openers : null} busy={busy} onScore={score}
          onClose={() => completeInnings({ noBatterAvailable: true })}
        />
      )}
      {open && current.complete && (
        <section className={styles.panel}>
          <h2>{match.result ? 'The match is decided' : 'The innings is over'}</h2>
          <p>{match.result ? `${match.result.summary}.` : `${END[current.endReason]}: ${current.total}/${current.wickets} in ${current.overs} overs.`} Check the last ball before you confirm. {match.result && 'The score cannot be corrected afterwards.'}</p>
          {match.result ? (
            <ConfirmButton question="Finish the match with this result?" confirmText="Yes, finish the match" disabled={busy} onConfirm={() => command.send({ path: commandPath.completeMatch(matchId), body: { expectedVersion: match.version } })}>Complete match</ConfirmButton>
          ) : <button type="button" className={styles.primary} disabled={busy} onClick={() => completeInnings()}>Complete innings</button>}
          {current.endReason !== 'TARGET_REACHED' && <LatePenalty match={match} innings={current} busy={busy} onScore={score} />}
        </section>
      )}

      {viewed && (
        <section className={styles.panel}>
          {match.innings.length > 1 && (
            <Choice label="Innings" value={viewed.inningsId} onChange={setShown} options={match.innings.map((i) => [i.inningsId, `Innings ${i.number}`])} />
          )}
          <Choice label="Details" value={tab} onChange={setTab} options={[['history', 'Commentary and corrections'], ['overs', 'Overs'], ['card', 'Scorecard']]} />
          {tab === 'history' && <HistoryPanel key={viewed.inningsId} match={match} innings={viewed} busy={busy} conflict={command.error?.details?.conflictsWith?.sequence} onCorrect={correct} />}
          {tab === 'overs' && <Overs innings={viewed} />}
          {tab === 'card' && <Scorecard innings={viewed} />}
        </section>
      )}

      {['READY', 'LIVE', 'INNINGS_BREAK'].includes(match.status) && !match.result && (
        <EndEarly busy={busy} onEnd={(reason) => command.send({ path: commandPath.endEarly(matchId), body: { expectedVersion: match.version, reason } })} />
      )}
    </div>
  );
}

/** Tells the operator what happened to the last command, and keeps an unanswered one until it is settled. */
function Notice({ command, offline }) {
  const { error, unconfirmed, busy } = command;
  if (busy) return <p role="status" className={styles.saving}>Saving...</p>;
  if (unconfirmed) {
    return (
      <div role="alert" className={styles.warning}>
        <p><strong>Not confirmed yet.</strong> {error.status ? error.message : 'The connection was lost before the server answered.'} Send it again: it is never counted twice.</p>
        <button type="button" className={styles.primary} onClick={command.resend}>Send again</button>
      </div>
    );
  }
  if (error) {
    const ball = error.details?.conflictsWith?.sequence;
    return (
      <div role="alert" className={styles.error}>
        <p>{error.message}{ball ? `. Entry #${ball} no longer fits. Correct it together with this one.` : ''}</p>
        <button type="button" onClick={command.dismissError}>Close</button>
      </div>
    );
  }
  if (offline) return <p role="alert" className={styles.warning}>The latest score could not be loaded. This screen may be out of date.</p>;
  return null;
}

/** Penalty runs awarded on the last ball still count after the innings, so they can be added before it is confirmed. */
function LatePenalty({ match, innings, busy, onScore }) {
  const batting = match.teams.find((t) => t.id === innings.battingTeamId).players;
  const bowling = match.teams.find((t) => t.id !== innings.battingTeamId).players;
  const award = (penaltyToBowling) => onScore({
    kind: 'NON_BALL', batterId: batting[0].id, nonStrikerId: batting[1].id, bowlerId: bowling[0].id, extraType: 'PENALTY', extraRuns: 5, penaltyToBowling,
  });
  return (
    <details>
      <summary>Penalty runs on the last ball</summary>
      <div className={styles.row}>
        <button type="button" disabled={busy} onClick={() => award(false)}>5 to the batting side</button>
        <button type="button" disabled={busy} onClick={() => award(true)}>5 to the bowling side</button>
      </div>
    </details>
  );
}

function EndEarly({ busy, onEnd }) {
  const [reason, setReason] = useState('');
  return (
    <details className={styles.panel}>
      <summary>The match cannot go on</summary>
      <p>Ends the match without a winner. It is recorded as abandoned if no ball was bowled, otherwise as no result. This cannot be undone.</p>
      <label className={styles.field}>Reason<input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="For example: rain" /></label>
      <ConfirmButton question="End the match for good?" confirmText="Yes, end the match" disabled={busy || reason.trim().length < 3} onConfirm={() => onEnd(reason)} danger>End match early</ConfirmButton>
    </details>
  );
}
