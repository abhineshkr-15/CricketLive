import { commentaryFallback, llmCommentary, buildMatchContext, inningsSummaryFallback, llmEnabled } from './ai.js';
import { scoreOver } from './predictions.js';

// Ball simulator. Drives an always-live match (default id "demo"): at least one
// ball every 3 seconds, looping forever, producing realistic weighted
// outcomes, correct over/wicket bookkeeping and per-ball snapshot payloads.

const TEAMS = {
  A: {
    batting: ['Rohit', 'Gill', 'Virat', 'Rahul', 'Hardik', 'Pant', 'Jadeja', 'Axar', 'Bumrah', 'Siraj', 'Kuldeep'],
    bowling: ['Bumrah', 'Siraj', 'Hardik', 'Kuldeep', 'Axar'],
  },
  B: {
    batting: ['Buttler', 'Salt', 'Livingstone', 'Brook', 'Stokes', 'Curran', 'Woakes', 'Rashid', 'Wood', 'Archer', 'Atkinson'],
    bowling: ['Archer', 'Wood', 'Rashid', 'Curran', 'Woakes'],
  },
};

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function ballOutcome() {
  const r = Math.random();
  if (r < 0.04) return { kind: 'wicket' };
  if (r < 0.10) return { kind: 'extra', extra: 'wide', runs: 1 };
  if (r < 0.14) return { kind: 'extra', extra: 'noball', runs: 1 };
  const runRoll = Math.random();
  let batRuns = 0;
  if (runRoll < 0.32) batRuns = 0;
  else if (runRoll < 0.68) batRuns = 1;
  else if (runRoll < 0.79) batRuns = 2;
  else if (runRoll < 0.82) batRuns = 3;
  else if (runRoll < 0.94) batRuns = 4;
  else batRuns = 6;
  return { kind: 'runs', batRuns };
}

function oversText(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export class Simulator {
  constructor({ store, hub }) {
    this.store = store;
    this.hub = hub;
    this.timers = new Map(); // matchId -> interval handle
  }

  isRunning(matchId) { return this.timers.has(matchId); }

  start(matchId, intervalMs = Number(process.env.BALL_INTERVAL_MS || 3000)) {
    if (this.timers.has(matchId)) return { started: false };
    const tick = () => this.#tick(matchId);
    this.timers.set(matchId, setInterval(tick, Math.max(1500, intervalMs)));
    // Fire the first ball immediately so a fresh visitor sees action at once.
    setTimeout(tick, 400);
    return { started: true };
  }

  stop(matchId) {
    const t = this.timers.get(matchId);
    if (t) { clearInterval(t); this.timers.delete(matchId); return { stopped: true }; }
    return { stopped: false };
  }

  #tick(matchId) {
    try {
      const match = this.store.match(matchId);
      if (!match) return;
      const ball = this.#bowl(matchId, match);
      if (!ball) return;
      this.hub.broadcast(matchId, ball);
      this.hub.broadcast(matchId, {
        type: 'score',
        matchId,
        innings: ball.innings,
        score: ball.score,
        battingTeam: ball.battingTeam,
        bowlingTeam: ball.bowlingTeam,
        target: ball.target,
        nextOver: { innings: ball.innings, over: match.state.overIndex + 1 },
      });
      if (llmEnabled()) {
        // Never block the live feed: LLM commentary lands asynchronously.
        llmCommentary(ball).then((text) => {
          if (text) this.hub.broadcast(matchId, { type: 'commentary', seq: ball.seq, text });
        }).catch(() => {});
      }
      this.#afterBall(matchId, match, ball);
    } catch (err) {
      console.error('[simulator] tick failed:', err);
    }
  }

  #bowl(matchId, match) {
    const st = match.state;
    const battingTeam = st.innings === 1 ? TEAMS.A : TEAMS.B;
    const bowlingTeam = st.innings === 1 ? TEAMS.B : TEAMS.A;
    const batter = battingTeam.batting[st.batterIdx % battingTeam.batting.length];
    const bowler = bowlingTeam.bowling[st.bowlerIdx % bowlingTeam.bowling.length];

    const oc = ballOutcome();
    st.seq += 1;
    const legal = oc.kind !== 'extra';
    const wicket = oc.kind === 'wicket';
    const batRuns = oc.kind === 'runs' ? oc.batRuns : 0;
    const runs = oc.kind === 'runs' ? oc.batRuns : oc.kind === 'extra' ? oc.runs : 0;

    const ballInOver = legal ? (st.legalBalls % 6) + 1 : (st.legalBalls % 6) + 1; // display only
    const overNo = st.overIndex + 1; // 1-based over this delivery belongs to

    st.totalRuns += runs;
    st.legalBalls += legal ? 1 : 0;
    if (wicket) {
      st.totalWickets += 1;
      st.batterIdx += 1; // next batter walks in
    }
    st.runRate = st.legalBalls >= 6 ? +(st.totalRuns / (st.legalBalls / 6)).toFixed(2) : +(st.totalRuns / Math.max(st.legalBalls / 6, 1 / 6)).toFixed(2);

    const ball = {
      type: 'ball',
      matchId,
      seq: st.seq,
      innings: st.innings,
      over: overNo,
      ballInOver,
      legal,
      extra: oc.kind === 'extra' ? oc.extra : null,
      runs,
      batRuns,
      wicket,
      batter,
      bowler,
      score: {
        runs: st.totalRuns,
        wickets: st.totalWickets,
        overs: oversText(st.legalBalls),
        runRate: st.runRate,
      },
      battingTeam: st.innings === 1 ? match.teams[0] : match.teams[1],
      bowlingTeam: st.innings === 1 ? match.teams[1] : match.teams[0],
      target: st.innings === 2 ? this.store.target(matchId, 2) : null,
      ts: Date.now(),
    };
    ball.commentary = commentaryFallback(ball);
    this.store.pushBall(matchId, ball);
    return ball;
  }

  #afterBall(matchId, match, ball) {
    const st = match.state;
    const overCompleted = ball.legal && st.legalBalls % 6 === 0;
    const inningsOver = st.totalWickets >= 10 || st.legalBalls >= 120;

    if (overCompleted) {
      st.overIndex += 1;
      st.bowlerIdx += 1;
      const overRuns = this.store.balls(matchId)
        .filter((b) => b.innings === st.innings && b.over === ball.over)
        .reduce((a, b) => a + b.runs, 0);
      scoreOver({
        store: this.store,
        hub: this.hub,
        matchId,
        innings: st.innings,
        over: ball.over,
        overRuns,
        userLookup: (id) => this.store.findUserById(id),
      });
      this.hub.broadcast(matchId, {
        type: 'over-end',
        matchId,
        innings: st.innings,
        over: ball.over,
        runs: overRuns,
      });
      this.store.prunePredictions(matchId, st.innings, st.overIndex);
    }

    if (inningsOver) {
      const summaryCtx = buildMatchContext(matchId, match, this.store.balls(matchId), this.store.target(matchId, 2));
      const highlights = inningsSummaryFallback(summaryCtx, st.innings);
      this.hub.broadcast(matchId, { type: 'innings-summary', matchId, innings: st.innings, highlights });

      st.inningsTotals[st.innings] = { runs: st.totalRuns, wickets: st.totalWickets, balls: st.legalBalls };
      if (st.innings === 1) {
        this.store.setTarget(matchId, 2, st.totalRuns + 1);
        // second innings: reset counters, sequence keeps climbing
        st.innings = 2; st.overIndex = 0; st.legalBalls = 0;
        st.totalRuns = 0; st.totalWickets = 0; st.batterIdx = 0; st.bowlerIdx = 0;
      } else {
        // loop forever: back to a fresh first innings
        st.innings = 1; st.overIndex = 0; st.legalBalls = 0;
        st.totalRuns = 0; st.totalWickets = 0; st.batterIdx = 0; st.bowlerIdx = 0;
        this.store.setTarget(matchId, 2, null);
        this.store.setTarget(matchId, 1, null);
      }
      this.store.markDirty();
    }
  }
}
