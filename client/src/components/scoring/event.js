// Converts between what an operator chooses on screen and the event the API expects. It only arranges the operator's
// choices: the server decides what they are worth and whether they are allowed.

/** A random key for one action. A retry of that action must send the same key. */
export function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * form: { batterId, nonStrikerId, bowlerId, bowlerReplaced, delivery, runSource, runs, boundary, crossings, dismissalType, out, fielderId }
 * - delivery: LEGAL, WIDE, NO_BALL, BYE or LEG_BYE
 * - runs: runs completed or hit, without the one-run wide or no-ball penalty
 * - runSource: on a no-ball, whether those runs came off the bat (BAT), as byes or as leg byes
 * - crossings: '' lets the server work it out
 */
export function buildEvent(form) {
  const runs = Number(form.runs) || 0;
  const event = { batterId: form.batterId, nonStrikerId: form.nonStrikerId, bowlerId: form.bowlerId };
  if (form.bowlerReplaced) event.bowlerReplaced = true;
  if (form.boundary) event.isBoundary = true;

  if (form.delivery === 'WIDE') Object.assign(event, { extraType: 'WIDE', extraRuns: runs + 1 });
  else if (form.delivery === 'NO_BALL') {
    const offBat = form.runSource !== 'BYE' && form.runSource !== 'LEG_BYE';
    event.extraType = 'NO_BALL';
    event.extraRuns = offBat ? 1 : runs + 1;
    if (offBat) event.batterRuns = runs;
    else if (runs > 0) event.noBallRunsType = form.runSource;
  } else if ((form.delivery === 'BYE' || form.delivery === 'LEG_BYE') && runs > 0) Object.assign(event, { extraType: form.delivery, extraRuns: runs });
  else event.batterRuns = runs;

  if (form.crossings !== '' && form.crossings !== undefined && form.crossings !== null) event.crossings = Number(form.crossings);
  if (form.dismissalType) {
    event.dismissalType = form.dismissalType;
    event.dismissedPlayerId = form.out === 'nonStriker' ? form.nonStrikerId : form.batterId;
    if (form.fielderId) event.fielderId = form.fielderId;
  }
  return event;
}

/** Fills the form from a recorded ball, for correcting it. */
export function formFromEvent(event) {
  const penalty = event.extraType === 'WIDE' || event.extraType === 'NO_BALL' ? 1 : 0;
  const runs = event.batterRuns + event.extraRuns - penalty;
  return {
    batterId: event.batterId, nonStrikerId: event.nonStrikerId, bowlerId: event.bowlerId, bowlerReplaced: Boolean(event.bowlerReplaced),
    delivery: event.extraType === 'NONE' ? 'LEGAL' : event.extraType,
    runSource: event.noBallRunsType ?? 'BAT',
    runs,
    boundary: Boolean(event.isBoundary),
    // Shown only when it was not simply one crossing per run, so that changing the runs does not leave an old value behind.
    crossings: event.dismissalType || (!event.isBoundary && event.crossings !== runs) ? event.crossings : '',
    dismissalType: event.dismissalType ?? '',
    out: event.dismissedPlayerId && event.dismissedPlayerId === event.nonStrikerId ? 'nonStriker' : 'striker',
    fielderId: event.fielderId ?? '',
  };
}

/** Which rule column applies to a delivery: byes and leg byes are legal balls. */
export const deliveryRule = (delivery) => (delivery === 'WIDE' || delivery === 'NO_BALL' ? delivery : 'LEGAL');

const NAMES = {
  BOWLED: 'Bowled', CAUGHT: 'Caught', LBW: 'LBW', RUN_OUT: 'Run out', STUMPED: 'Stumped', HIT_WICKET: 'Hit wicket',
  HIT_BALL_TWICE: 'Hit the ball twice', OBSTRUCTING_FIELD: 'Obstructing the field', TIMED_OUT: 'Timed out',
  RETIRED_OUT: 'Retired out', RETIRED_NOT_OUT: 'Retired not out',
};
export const dismissalName = (type) => NAMES[type] ?? type;
