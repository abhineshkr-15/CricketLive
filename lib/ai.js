// AI layer. Every capability has a deterministic, data-grounded fallback so
// the app is fully functional with zero keys configured. If any provider key
// is present we additionally use the LLM for commentary and Q&A, always
// non-blocking for the live feed and always grounded in stored match data.

const BLOCKLIST = [
  /\b(idiot|stupid|bastard|bloody fool)\b/i,
  /\b(f+u+c*k+|sh+i+t+|b+i+t+c+h+)\b/i,
  /\b(abuse|abusing)\b.*\b(you|u|r)\b/i,
  /\bkill (you|u|him|her|them)\b/i,
  /(?:^|\s)(fcuk|fuk|f*u*c*k)(?:\s|$)/i,
];

export function moderateText(text) {
  const t = String(text || '');
  if (!t.trim()) return { ok: false, reason: 'Message is empty' };
  if (t.length > 500) return { ok: false, reason: 'Message too long' };
  for (const rx of BLOCKLIST) {
    if (rx.test(t)) return { ok: false, reason: 'Blocked by moderation: abusive or inappropriate language' };
  }
  return { ok: true };
}

// ---- LLM adapter (optional) -------------------------------------------
function llmConfig() {
  if (process.env.OPENAI_API_KEY) {
    return {
      url: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1') + '/chat/completions',
      key: process.env.OPENAI_API_KEY,
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    };
  }
  if (process.env.GROQ_API_KEY) {
    return {
      url: 'https://api.groq.com/openai/v1/chat/completions',
      key: process.env.GROQ_API_KEY,
      model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
    };
  }
  if (process.env.OPENROUTER_API_KEY) {
    return {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: process.env.OPENROUTER_API_KEY,
      model: process.env.OPENROUTER_MODEL || 'meta-llama/llama-3.1-8b-instruct',
    };
  }
  if (process.env.GEMINI_API_KEY) {
    return {
      gemini: true,
      url: `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GEMINI_MODEL || 'gemini-1.5-flash'}:generateContent`,
      key: process.env.GEMINI_API_KEY,
    };
  }
  return null;
}

export function llmEnabled() { return !!llmConfig(); }

async function callLLM(system, user, maxTokens = 220) {
  const cfg = llmConfig();
  if (!cfg) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let body, headers = { 'content-type': 'application/json' };
    if (cfg.gemini) {
      body = JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.7 },
      });
      headers['x-goog-api-key'] = cfg.key;
    } else {
      headers.authorization = `Bearer ${cfg.key}`;
      body = JSON.stringify({
        model: cfg.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        max_tokens: maxTokens,
        temperature: 0.7,
      });
    }
    const res = await fetch(cfg.url, { method: 'POST', headers, body, signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim()
      || data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim()
      || null;
  } catch {
    return null;
  }
}

// ---- Commentary (M6a) ---------------------------------------------------
// Instant fallback line ships with the ball payload so the live feed is never
// blocked; when an LLM is configured we push a richer "commentary" message.
export function commentaryFallback(ball) {
  const who = ball.batter, bowl = ball.bowler;
  if (ball.wicket) return `OUT! ${bowl} strikes and ${who} has to walk back. Big moment in this game!`;
  if (ball.extra === 'wide') return `Way too wide from ${bowl}, an extra run and the ball to bowl again.`;
  if (ball.extra === 'noball') return `No-ball! ${bowl} overstepped, a free run and pressure builds.`;
  if (ball.batRuns === 6) return `That is massive! ${who} launches it clean over the ropes for SIX.`;
  if (ball.batRuns === 4) return `Beautifully struck! ${who} finds the gap and races away for FOUR.`;
  if (ball.batRuns === 3) return `Great running! ${who} pushes hard and steals three.`;
  if (ball.batRuns === 2) return `Placed into the deep by ${who}, they come back for two.`;
  if (ball.batRuns === 1) return `Worked away softly by ${who}, easy single taken.`;
  return `Dot ball. ${bowl} keeps it tight and ${who} can't get it away.`;
}

export async function llmCommentary(ball) {
  const prompt = [
    `Match state: innings ${ball.innings}, over ${ball.over}.${ball.ballInOver}, score ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} overs).`,
    `This ball: batter ${ball.batter}, bowler ${ball.bowler}, ${ball.wicket ? 'WICKET' : ball.extra ? ball.extra : ball.batRuns + ' run(s) off the bat'}.`,
    'Write exactly one short punchy commentary sentence for this ball. Use only these facts. No numbers you were not given.',
  ].join(' ');
  return callLLM('You are a crisp, energetic cricket commentator. One sentence only.', prompt, 90);
}

// ---- Ask the match (M6b) -------------------------------------------------
function fmtOvers(balls) { return `${Math.floor(balls / 6)}.${balls % 6}`; }

export function buildMatchContext(matchId, match, balls, target) {
  const ctx = { matchId, title: match.title, teams: match.teams, innings: [] };
  const perInnings = new Map();
  for (const b of balls) {
    let inn = perInnings.get(b.innings);
    if (!inn) { inn = { innings: b.innings, runs: 0, wickets: 0, balls: 0, sixes: 0, fours: 0, batters: {}, bestOver: null }; perInnings.set(b.innings, inn); }
    inn.runs += b.runs;
    if (b.wicket) inn.wickets += 1;
    if (b.legal) inn.balls += 1;
    if (b.batRuns === 6) inn.sixes += 1;
    if (b.batRuns === 4) inn.fours += 1;
    const bt = (inn.batters[b.batter] ??= { runs: 0, balls: 0, sixes: 0 });
    bt.runs += b.batRuns; if (b.legal) bt.balls += 1; if (b.batRuns === 6) bt.sixes += 1;
  }
  for (const inn of perInnings.values()) {
    const batters = Object.entries(inn.batters).map(([name, s]) => ({ name, ...s })).sort((a, b) => b.runs - a.runs);
    ctx.innings.push({
      innings: inn.innings, runs: inn.runs, wickets: inn.wickets, overs: fmtOvers(inn.balls),
      sixes: inn.sixes, fours: inn.fours, batters, target: inn.innings === 2 ? target : null,
    });
  }
  ctx.current = match.state
    ? {
        innings: match.state.innings, runs: match.state.totalRuns, wickets: match.state.totalWickets,
        overs: fmtOvers(match.state.legalBalls),
        runRate: match.state.legalBalls ? +(match.state.totalRuns / (match.state.legalBalls / 6)).toFixed(2) : 0,
        nextOver: { innings: match.state.innings, over: match.state.overIndex + 1 },
      }
    : null;
  return ctx;
}

export function askFallback(question, ctx) {
  const q = String(question || '').toLowerCase();
  const cur = ctx.innings.at(-1);
  if (!cur) return 'The match has not recorded any deliveries yet, so I cannot answer that from the data.';
  const top = cur.batters[0];
  const has = (...words) => words.some((w) => q.includes(w));
  if (has('top scorer', 'highest run', 'top run', 'most run', 'leading run', 'best batter', 'best batsman', 'top batsman')) {
    if (!top) return 'No batter has scored a run yet in this innings.';
    return `Top scorer in innings ${cur.innings}: ${top.name} with ${top.runs} run${top.runs === 1 ? '' : 's'} from ${top.balls} ball${top.balls === 1 ? '' : 's'} faced, including ${top.sixes} six(es).`;
  }
  if (has('top scorer') === false && has('score', 'total', 'how many runs') && !has('need', 'require', 'target')) {
    return `Innings ${cur.innings}: ${cur.runs}/${cur.wickets} in ${cur.overs} overs${cur.runRate != null ? '' : ''}.`;
  }
  if (has('run rate', 'crr', 'current rate')) {
    const rr = cur.runs / (parseFloat(cur.overs) || 0) || (ctx.current?.runRate ?? 0);
    return `Current run rate in innings ${cur.innings} is ${ctx.current ? ctx.current.runRate.toFixed(2) : rr.toFixed(2)}.`;
  }
  if (has('wicket', 'wickets', 'fallen')) {
    return `Innings ${cur.innings} has lost ${cur.wickets} wicket${cur.wickets === 1 ? '' : 's'} so far.`;
  }
  if (has('six', 'sixes', 'boundary', 'four', 'fours')) {
    return `Innings ${cur.innings} so far: ${cur.sixes} six(es) and ${cur.fours} four(s).`;
  }
  if (has('target', 'required', 'need to win', 'chase')) {
    if (cur.innings === 2 && ctx.innings.length >= 2) {
      const first = ctx.innings[0];
      const target = first.runs + 1;
      const remaining = target - cur.runs;
      return `The target is ${target}. The chasing side still needs ${Math.max(remaining, 0)} run${remaining === 1 ? '' : 's'}.`;
    }
    return 'No target is set yet because the second innings has not started.';
  }
  if (has('who won', 'result', 'winner')) {
    return 'I can only answer from recorded match data, and a completed result is not in the data yet.';
  }
  if (has('who is batting', 'batting now', 'current batter', 'striker')) {
    return top ? `${top.name} is among the runs with ${top.runs} so far this innings.` : 'No batter has faced a recorded delivery yet.';
  }
  return 'I can only answer questions that the recorded match data supports (scores, top scorers, run rates, wickets, boundaries, targets). Try asking "who is the top scorer?".';
}

export async function askLLM(question, ctx) {
  const system = 'You answer questions about a cricket match strictly from the supplied JSON data. Never invent or estimate numbers. If the data cannot answer, say exactly that you cannot answer from the recorded data. Keep answers under 60 words.';
  const prompt = `DATA:\n${JSON.stringify(ctx).slice(0, 6000)}\n\nQUESTION: ${question}`;
  return callLLM(system, prompt, 220);
}

// ---- Innings summary (G2) ------------------------------------------------
export function inningsSummaryFallback(ctx, inningsNo) {
  const inn = ctx.innings.find((i) => i.innings === inningsNo);
  if (!inn) return [`Innings ${inningsNo} ended.`];
  const lines = [];
  const top = inn.batters[0];
  lines.push(top ? `Top scorer: ${top.name} with ${top.runs} from ${top.balls} balls.` : `Innings ${inningsNo} folded without a big individual score.`);
  lines.push(`Innings total: ${inn.runs}/${inn.wickets} in ${inn.overs} overs with ${inn.sixes} six(es) and ${inn.fours} four(s).`);
  const second = inn.batters[1];
  lines.push(second ? `Solid support from ${second.name} (${second.runs}).` : 'The bowling side kept striking at regular intervals.');
  return lines;
}
