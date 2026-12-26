import styles from './scoring.module.css';

const STATUS = {
  SCHEDULED: 'Not ready yet', READY: 'Ready to start', LIVE: 'Live', INNINGS_BREAK: 'Innings break', COMPLETED: 'Completed',
  ABANDONED: 'Abandoned', NO_RESULT: 'No result', CANCELLED: 'Cancelled',
};
export const operatorStatus = (status) => STATUS[status] ?? status;
const rate = (value) => (value === null ? '–' : value.toFixed(2));

/** Match information and the official score, exactly as the server calculated it. */
export default function ScoreHeader({ match, names, statusText = operatorStatus }) {
  const teamName = (id) => match.teams.find((t) => t.id === id).name;
  const current = match.innings.at(-1);
  const batter = (id) => {
    const row = current.batters.find((b) => b.playerId === id);
    return row ? `${row.name} ${row.runs} (${row.balls})` : names.get(id);
  };
  const bowler = current?.bowlers.find((b) => b.playerId === current.currentBowlerId);
  const over = current?.overSummaries.at(-1);

  return (
    <header className={styles.header}>
      <p className={styles.meta}>
        <span className={match.status === 'LIVE' ? styles.live : styles.badge}>{statusText(match.status)}</span>
        {match.format} · {match.tournament.name} · {match.venue.name}, {match.venue.city}
      </p>
      <h1>{match.teams[0].name} v {match.teams[1].name}</h1>
      {match.innings.map((innings) => (
        <p key={innings.inningsId} className={innings === current ? styles.score : styles.earlier}>
          <span>{teamName(innings.battingTeamId)}</span>
          <strong data-testid={innings === current ? 'score' : undefined}>{innings.total}/{innings.wickets}</strong>
          <span>{innings.overs} overs</span>
        </p>
      ))}
      {current && !current.complete && (
        <>
          <p className={styles.rates}>
            <span>Run rate {rate(current.runRate)}</span>
            {current.target !== null && (
              <span>Target {current.target}: {current.runsNeeded} needed from {current.ballsRemaining} balls, required rate {rate(current.requiredRunRate)}</span>
            )}
            {current.freeHit && <strong className={styles.freeHit}>Free hit</strong>}
          </p>
          <dl className={styles.crease}>
            <div><dt>On strike</dt><dd>{current.strikerId ? batter(current.strikerId) : 'New batter'}</dd></div>
            <div><dt>Non-striker</dt><dd>{current.nonStrikerId ? batter(current.nonStrikerId) : 'New batter'}</dd></div>
            <div><dt>Bowler</dt><dd>{bowler ? `${bowler.name} ${bowler.wickets}/${bowler.runsConceded} (${bowler.overs})` : 'New over'}</dd></div>
            <div><dt>This over</dt><dd>{bowler && over ? over.balls.map((b) => b.label).join('  ') : '–'}</dd></div>
          </dl>
        </>
      )}
      {(match.resultSummary ?? match.result?.summary) && <p className={styles.result}>{match.resultSummary ?? match.result.summary}</p>}
    </header>
  );
}
