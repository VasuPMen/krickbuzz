import styles from './scoring.module.css';

const number = (value) => (value === null ? '–' : value.toFixed(2));

export function Scorecard({ innings }) {
  const { extras } = innings;
  const total = Object.values(extras).reduce((sum, runs) => sum + runs, 0);
  return (
    <div className={styles.tables}>
      <table>
        <caption>Batting</caption>
        <thead><tr><th scope="col">Batter</th><th scope="col">R</th><th scope="col">B</th><th scope="col">4s</th><th scope="col">6s</th><th scope="col">SR</th></tr></thead>
        <tbody>
          {innings.batters.map((b) => (
            <tr key={b.playerId}>
              <th scope="row">{b.name}<small>{b.dismissalText ?? 'not out'}</small></th>
              <td>{b.runs}</td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td><td>{number(b.strikeRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>Extras {total} (b {extras.byes}, lb {extras.legByes}, w {extras.wides}, nb {extras.noBalls}, p {extras.penalties}). Total {innings.total}/{innings.wickets} in {innings.overs} overs.</p>
      <table>
        <caption>Bowling</caption>
        <thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">M</th><th scope="col">R</th><th scope="col">W</th><th scope="col">Wd</th><th scope="col">Nb</th><th scope="col">Econ</th></tr></thead>
        <tbody>
          {innings.bowlers.map((b) => (
            <tr key={b.playerId}>
              <th scope="row">{b.name}</th>
              <td>{b.overs}</td><td>{b.maidens}</td><td>{b.runsConceded}</td><td>{b.wickets}</td><td>{b.wides}</td><td>{b.noBalls}</td><td>{number(b.economy)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {innings.fallOfWickets.length > 0 && <p><strong>Fall of wickets:</strong> {innings.fallOfWickets.map((w) => `${w.runs}/${w.wicketNumber} (${w.name}, ${w.overText})`).join(', ')}</p>}
      {innings.partnerships.length > 0 && <p><strong>Partnerships:</strong> {innings.partnerships.map((p) => `${p.runs} off ${p.balls} (${p.batters.join(' and ')})`).join('; ')}</p>}
    </div>
  );
}

export function Overs({ innings }) {
  if (innings.overSummaries.length === 0) return <p>No overs bowled yet.</p>;
  return (
    <ol className={styles.overs}>
      {[...innings.overSummaries].reverse().map((over) => (
        <li key={over.overNumber}>
          <span><strong>Over {over.overNumber}</strong> {over.bowler ?? ''}</span>
          <span className={styles.balls}>{over.balls.map((b) => <span key={b.id} className={styles.ball}>{b.label}</span>)}</span>
          <span>{over.runs} {over.runs === 1 ? 'run' : 'runs'}</span>
        </li>
      ))}
    </ol>
  );
}
