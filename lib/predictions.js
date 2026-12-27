// Predictions (M4). A fan predicts the runs bucket for the NEXT over before it
// starts. Keys are `${innings}:${over}`; because we only ever accept a
// prediction for the over that has not started yet, the moment the over begins
// the prediction window naturally locks. One prediction per fan per over.

export const BUCKETS = ['0-5', '6-10', '11+'];

export function bucketFor(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

export function bucketAdjacentness(a, b) {
  return Math.abs(BUCKETS.indexOf(a) - BUCKETS.indexOf(b));
}

export function validatePrediction({ innings, over, bucket }, match) {
  if (!BUCKETS.includes(bucket)) return { ok: false, error: `bucket must be one of ${BUCKETS.join(', ')}` };
  if (!Number.isInteger(innings) || !Number.isInteger(over)) return { ok: false, error: 'innings and over must be integers' };
  const state = match?.state;
  if (!state || state.status !== 'live') return { ok: false, error: 'Match is not live' };
  const nextOver = state.overIndex + 1;
  if (innings !== state.innings) {
    return { ok: false, error: `Predictions are open for innings ${state.innings} over ${nextOver} only` };
  }
  if (over !== nextOver) {
    return { ok: false, error: over < nextOver ? 'That over has already started; predictions are locked' : 'You can only predict the very next over' };
  }
  return { ok: true };
}

// Called when an over completes: scores every prediction for that over.
export function scoreOver({ store, hub, matchId, innings, over, overRuns, userLookup }) {
  const preds = store.predictions(matchId);
  const key = store.predictionKey(innings, over);
  const entries = preds[key];
  if (!entries) return;
  const actual = bucketFor(overRuns);
  const scores = store.scores(matchId);
  for (const [userId, prediction] of Object.entries(entries)) {
    const dist = bucketAdjacentness(prediction.bucket, actual);
    const pts = dist === 0 ? 10 : dist === 1 ? 3 : 0;
    const rec = (scores[userId] ??= { userId, points: 0, exact: 0, close: 0, predictions: 0 });
    rec.points += pts;
    rec.predictions += 1;
    if (dist === 0) rec.exact += 1;
    if (dist === 1) rec.close += 1;
  }
  delete preds[key];
  store.markDirty();
  hub.broadcast(matchId, { type: 'over-scored', innings, over, runs: overRuns, bucket: actual });
  hub.broadcast(matchId, { type: 'leaderboard', leaderboard: leaderboard(store, matchId, userLookup) });
}

export function leaderboard(store, matchId, userLookup) {
  const scores = store.scores(matchId);
  return Object.values(scores)
    .map((rec) => {
      const user = userLookup(rec.userId);
      return {
        userId: rec.userId,
        name: user?.name || 'Fan',
        points: rec.points,
        exact: rec.exact,
        close: rec.close,
        predictions: rec.predictions,
      };
    })
    .sort((a, b) => b.points - a.points || b.exact - a.exact || a.name.localeCompare(b.name))
    .map((row, i) => ({ rank: i + 1, ...row }));
}
