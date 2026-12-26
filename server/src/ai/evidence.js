const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const best = (rows, by) => [...rows].sort(by)[0];
const STATUS = { SCHEDULED: 'not started', READY: 'not started', LIVE: 'live', INNINGS_BREAK: 'at the innings break', COMPLETED: 'finished', NO_RESULT: 'ended without a result', ABANDONED: 'abandoned', CANCELLED: 'cancelled' };

/**
 * Official data as short sentences. Everything an answer may need is worked out here by ordinary code, so the model never
 * has to calculate. These sentences are the only source of figures the model is given.
 */
export function matchFacts(match) {
  const team = (id) => match.teams.find((t) => t.id === id).name;
  const [a, b] = match.teams;
  const facts = [`${a.name} v ${b.name}, ${match.format}, ${match.tournament.name}, at ${match.venue.name}. The match is ${STATUS[match.status]}.`];
  if (match.resultSummary) facts.push(`Result: ${match.resultSummary}.`);
  if (match.toss) facts.push(`${team(match.toss.winnerTeamId)} won the toss and chose to ${match.toss.decision === 'BAT' ? 'bat' : 'bowl'}.`);
  for (const innings of match.innings) {
    const name = team(innings.battingTeamId);
    facts.push(`${name} ${innings.complete ? 'scored' : 'are batting and have scored'} ${innings.total}/${innings.wickets} in ${innings.overs} overs${innings.runRate === null ? '' : `, a run rate of ${innings.runRate}`}.`);
    if (!innings.complete) {
      const at = (id) => innings.batters.find((x) => x.playerId === id);
      const pair = [innings.strikerId, innings.nonStrikerId].map(at).filter(Boolean);
      if (pair.length > 0) facts.push(`Batting now: ${pair.map((p) => `${p.name} ${p.runs} off ${plural(p.balls, 'ball')}`).join(' and ')}.`);
      const bowling = innings.bowlers.find((x) => x.playerId === innings.currentBowlerId);
      if (bowling) facts.push(`Bowling now: ${bowling.name}, ${bowling.wickets}/${bowling.runsConceded} in ${bowling.overs} overs.`);
      if (innings.target !== null) facts.push(`${name} need ${plural(innings.runsNeeded, 'more run')} from ${plural(innings.ballsRemaining, 'ball')} to reach the target of ${innings.target}. The required run rate is ${innings.requiredRunRate}.`);
      else facts.push(`This is the first innings, so there is no target or required run rate yet. ${plural(innings.ballsRemaining, 'ball')} remain in it.`);
    }
    const top = best(innings.batters, (x, y) => y.runs - x.runs || x.balls - y.balls);
    if (top) facts.push(`Top scorer for ${name}: ${top.name} with ${plural(top.runs, 'run')} off ${plural(top.balls, 'ball')}.`);
    if (innings.batters.length > 0) facts.push(`${name} batting: ${innings.batters.map((x) => `${x.name} ${x.runs} (${plural(x.balls, 'ball')}, ${plural(x.fours, 'four')}, ${plural(x.sixes, 'six').replace('sixs', 'sixes')}, ${x.dismissalText ?? 'not out'})`).join('; ')}.`);
    if (innings.bowlers.length > 0) facts.push(`Bowling against ${name}: ${innings.bowlers.map((x) => `${x.name} ${x.wickets}/${x.runsConceded} in ${x.overs} overs${x.economy === null ? '' : `, economy ${x.economy}`}`).join('; ')}.`);
    const overs = innings.overSummaries;
    const recent = overs.slice(-5);
    if (recent.length > 0) {
      const wickets = recent.flatMap((o) => o.balls).filter((x) => x.label.startsWith('W')).length;
      facts.push(`Last ${plural(recent.length, 'over')} of the ${name} innings: ${recent.map((o) => `over ${o.overNumber} ${plural(o.runs, 'run')} [${o.balls.map((x) => x.label).join(' ')}]`).join('; ')}.`);
      facts.push(`${name} scored ${plural(recent.reduce((n, o) => n + o.runs, 0), 'run')} for ${plural(wickets, 'wicket')} in ${recent.length === 1 ? 'the latest over' : `the last ${recent.length} overs`}.`);
    }
    if (innings.fallOfWickets.length > 0) facts.push(`Fall of ${name} wickets: ${innings.fallOfWickets.map((w) => `${w.runs}/${w.wicketNumber} (${w.name}, ${w.overText})`).join('; ')}.`);
    const stand = best(innings.partnerships, (x, y) => y.runs - x.runs);
    if (stand) facts.push(`Biggest partnership for ${name}: ${stand.runs} off ${plural(stand.balls, 'ball')} between ${stand.batters.join(' and ')}.`);
  }
  return facts;
}

export const teamFacts = (team) => [
  `${team.name}: played ${team.record.played}, won ${team.record.won}, lost ${team.record.lost}, tied ${team.record.tied} in finished matches.`,
  ...team.matches.completed.slice(0, 5).map((m) => `${m.teamA.name} v ${m.teamB.name}: ${m.resultSummary ?? STATUS[m.status]}.`),
];

export function playerFacts(player) {
  const lead = `${player.fullName}${player.team ? `, ${player.team.name}` : ''}, ${player.role.replace('_', ' ').toLowerCase()}.`;
  if (player.statistics.length === 0) return [lead, `${player.fullName} has not played a finished match here yet.`];
  return [lead, ...player.statistics.flatMap(({ format, matches, batting: b, bowling: w }) => [
    `${player.fullName} batting in ${format}: ${plural(matches, 'match').replace('matchs', 'matches')}, ${plural(b.innings, 'inning').replace(/inning$/, 'innings')}, ${plural(b.runs, 'run')}, highest ${b.highest ?? 'none'}, average ${b.average ?? 'not available'}, strike rate ${b.strikeRate ?? 'not available'}.`,
    `${player.fullName} bowling in ${format}: ${w.overs} overs, ${plural(w.wickets, 'wicket')} for ${plural(w.runs, 'run')}, best ${w.best ?? 'none'}, economy ${w.economy ?? 'not available'}.`,
  ])];
}

export const tournamentFacts = ({ tournament, rows }, matches) => [
  `${tournament.name}, ${tournament.format}: ${plural(matches.live.length, 'live match').replace('matchs', 'matches')}, ${matches.upcoming.length} upcoming and ${matches.completed.length} finished.`,
  ...rows.map((r, i) => `${tournament.name} table, position ${i + 1}: ${r.team.name}, ${plural(r.points, 'point')}, played ${r.played}, won ${r.won}, lost ${r.lost}, net run rate ${r.netRunRate}.`),
  ...matches.completed.slice(0, 5).map((m) => `${m.teamA.name} v ${m.teamB.name}: ${m.resultSummary ?? STATUS[m.status]}.`),
];

const numbers = (text) => text.match(/\d+(?:\.\d+)?/g) ?? [];
/**
 * Checks an answer against the facts it names. Every number must appear in one of them, or be one rounded to fewer
 * decimals. Returns the problems found; an empty list means the answer may be shown.
 */
export function groundingProblems({ answer, prediction = '', factIds }, facts) {
  const cited = factIds.map((id) => facts[id - 1]);
  if (cited.length === 0 || cited.includes(undefined)) return ['name the numbers of the facts you used'];
  const known = numbers(cited.join(' '));
  const supported = (n) => known.some((k) => k === n || (n.includes('.') && Number(k).toFixed(n.split('.')[1].length) === n) || Number(k) === Number(n));
  return [...new Set(numbers(`${answer} ${prediction}`))].filter((n) => !supported(n)).map((n) => `${n} is not in the facts you named`);
}
