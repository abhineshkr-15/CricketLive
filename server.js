import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';

import { Store } from './lib/store.js';
import { authMiddleware, hashPassword, verifyPassword, signToken, requireAuth, requireAdmin } from './lib/auth.js';
import { Hub } from './lib/hub.js';
import { Simulator } from './lib/simulator.js';
import { moderateText, buildMatchContext, askFallback, askLLM, llmEnabled } from './lib/ai.js';
import { validatePrediction, leaderboard, BUCKETS } from './lib/predictions.js';
import { rateLimitOk } from './lib/chatmod.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

const store = new Store(DATA_DIR);
const hub = new Hub();
const simulator = new Simulator({ store, hub });

const app = express();
app.use(express.json({ limit: '200kb' }));
app.use(authMiddleware(store));

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role });

function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || 'admin@krikbuzz.dev').toLowerCase();
  const password = process.env.ADMIN_PASSWORD || 'admin123';
  if (!store.findUserByEmail(email)) {
    store.addUser({
      id: `u${store.db.seq.user++}`,
      email,
      name: 'Match Admin',
      role: 'admin',
      passHash: hashPassword(password, store.db.secret),
      createdAt: Date.now(),
    });
    store.markDirty();
    console.log(`[seed] admin ready: ${email} / ${password}`);
  }
}

const adminEmails = (process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || 'admin@krikbuzz.dev')
  .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);

function matchSummary(match) {
  const st = match.state;
  return {
    id: match.id,
    title: match.title,
    teams: match.teams,
    format: match.format,
    status: st?.status || 'live',
    innings: st?.innings ?? null,
    score: st ? { runs: st.totalRuns, wickets: st.totalWickets, overs: `${Math.floor(st.legalBalls / 6)}.${st.legalBalls % 6}`, runRate: st.runRate ?? 0 } : null,
    target: st?.innings === 2 ? store.target(match.id, 2) : null,
    nextOver: st ? { innings: st.innings, over: st.overIndex + 1 } : null,
    simulating: simulator.isRunning(match.id),
    lastSeq: st?.seq ?? 0,
  };
}

// ---- health -------------------------------------------------------------
app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// ---- auth (M1) -----------------------------------------------------------
app.post('/api/auth/signup', (req, res) => {
  const { email, password, name } = req.body || {};
  const cleanEmail = String(email || '').toLowerCase().trim();
  const cleanName = String(name || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) return res.status(400).json({ error: 'A valid email is required' });
  if (!cleanName || cleanName.length < 2) return res.status(400).json({ error: 'Name must be at least 2 characters' });
  if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  if (store.findUserByEmail(cleanEmail)) return res.status(409).json({ error: 'An account with this email already exists' });
  const user = store.addUser({
    id: `u${store.db.seq.user++}`,
    email: cleanEmail,
    name: cleanName,
    role: adminEmails.includes(cleanEmail) ? 'admin' : 'fan',
    passHash: hashPassword(password, store.db.secret),
    createdAt: Date.now(),
  });
  const token = signToken({ sub: user.id }, store.db.secret);
  res.status(201).json({ token, user: publicUser(user) });
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = store.findUserByEmail(email);
  if (!user || !verifyPassword(password, store.db.secret, user.passHash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  const token = signToken({ sub: user.id }, store.db.secret);
  res.json({ token, user: publicUser(user) });
});

app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

// ---- matches (M2) ---------------------------------------------------------
app.get('/api/matches', (_req, res) => {
  res.json({ matches: store.matchIds().map((id) => matchSummary(store.match(id))) });
});

app.post('/api/matches', requireAdmin, (req, res) => {
  const { id, title, teams, format } = req.body || {};
  const cleanId = String(id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) return res.status(400).json({ error: 'Match id is required' });
  if (store.match(cleanId)) return res.status(409).json({ error: 'Match already exists' });
  const match = store.ensureMatch({
    id: cleanId,
    title: title || 'Exhibition T20',
    teams: Array.isArray(teams) && teams.length === 2 ? teams : ['Super Kings', 'Royal Strikers'],
    format: format || 'T20',
  });
  res.status(201).json({ match: matchSummary(match) });
});

app.get('/api/matches/:id', (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  res.json({ match: matchSummary(match) });
});

app.get('/api/matches/:id/balls', (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const since = Number(req.query.since || 0) || 0;
  const balls = store.ballsSince(req.params.id, since);
  res.json({ balls, lastSeq: match.state?.seq ?? balls.at(-1)?.seq ?? since });
});

// ---- predictions (M4) ------------------------------------------------------
app.post('/api/matches/:id/predictions', requireAuth, (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const body = {
    innings: Number(req.body?.innings),
    over: Number(req.body?.over),
    bucket: req.body?.bucket,
  };
  const check = validatePrediction(body, match);
  if (!check.ok) {
    const locked = /locked|started|only predict/i.test(check.error);
    return res.status(locked ? 409 : 400).json({ error: check.error });
  }
  const preds = store.predictions(req.params.id);
  const key = store.predictionKey(body.innings, body.over);
  preds[key] ??= {};
  if (preds[key][req.user.id]) {
    return res.status(409).json({ error: 'You have already predicted this over' });
  }
  preds[key][req.user.id] = { bucket: body.bucket, ts: Date.now() };
  store.markDirty();
  res.status(201).json({
    status: 'locked',
    prediction: { innings: body.innings, over: body.over, bucket: body.bucket },
    note: `Prediction locked for over ${body.over} of innings ${body.innings}`,
  });
});

app.get('/api/matches/:id/predictions/mine', requireAuth, (req, res) => {
  const preds = store.predictions(req.params.id);
  const mine = [];
  for (const [key, entries] of Object.entries(preds)) {
    if (entries[req.user.id]) {
      const [innings, over] = key.split(':').map(Number);
      mine.push({ innings, over, bucket: entries[req.user.id].bucket });
    }
  }
  res.json({ predictions: mine });
});

app.get('/api/matches/:id/leaderboard', (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  res.json({
    leaderboard: leaderboard(store, req.params.id, (id) => store.findUserById(id)),
    buckets: BUCKETS,
  });
});

// ---- chat (M5) --------------------------------------------------------------
app.get('/api/matches/:id/chat', (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const messages = store.chat(req.params.id).slice(-50);
  res.json({ messages });
});

app.post('/api/matches/:id/chat', requireAuth, (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const text = String(req.body?.text ?? '');
  const mod = moderateText(text);
  if (!mod.ok) return res.status(422).json({ error: mod.reason });
  const rl = rateLimitOk(req.user.id, 5, 10000);
  if (!rl.ok) return res.status(429).json({ error: 'Rate limit: max 5 messages per 10 seconds', retryInMs: Math.ceil(rl.retryInMs / 100) / 10 });
  const message = {
    id: `c${store.db.seq.chat++}`,
    matchId: req.params.id,
    userId: req.user.id,
    name: req.user.name,
    text: text.trim(),
    ts: Date.now(),
  };
  store.pushChat(req.params.id, message);
  hub.broadcast(req.params.id, { type: 'chat', message });
  res.status(201).json({ message });
});

// ---- Ask the match (M6b) ------------------------------------------------------
app.post('/api/matches/:id/ask', (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const question = String(req.body?.question ?? '').trim();
  if (!question) return res.status(400).json({ error: 'A question is required' });
  const ctx = buildMatchContext(req.params.id, match, store.balls(req.params.id), store.target(req.params.id, 2));
  res.json({ answer: askFallback(question, ctx) });
  // When an LLM is configured we also try a grounded answer and fan it out as
  // a follow-up message; the REST response above stays instant and data-true.
  if (llmEnabled()) {
    askLLM(question, ctx).then((answer) => {
      if (answer) hub.broadcast(req.params.id, { type: 'ask-answer', question, answer });
    }).catch(() => {});
  }
});

// ---- simulate (admin only) -----------------------------------------------------
app.post('/api/matches/:id/simulate', requireAdmin, (req, res) => {
  const match = store.match(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const action = req.body?.action || 'start';
  const result = action === 'stop' ? simulator.stop(req.params.id) : simulator.start(req.params.id);
  res.json({ status: 'ok', simulating: action !== 'stop', action, ...result });
});

app.get('/api/admin/stats', requireAdmin, (_req, res) => res.json({ ws: hub.stats(), matches: store.matchIds().length }));

// ---- static client ---------------------------------------------------------------
app.use(express.static(path.join(__dirname, 'public')));

app.use((req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, _req, res, _next) => {
  console.error('[http] error:', err.message);
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  res.status(500).json({ error: 'Internal server error' });
});

// ---- HTTP + WebSocket ---------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const matchId = url.searchParams.get('matchId') || 'demo';
  const since = Number(url.searchParams.get('since') || 0) || 0;
  const match = store.match(matchId);
  if (!match) {
    ws.send(JSON.stringify({ type: 'error', error: 'Match not found' }));
    ws.close();
    return;
  }
  // M3: replay every missed ball in seq order before live ones attach.
  try {
    for (const ball of store.ballsSince(matchId, since)) ws.send(JSON.stringify(ball));
  } catch {
    ws.close();
    return;
  }
  ws.send(JSON.stringify({
    type: 'hello',
    matchId,
    replayed: store.ballsSince(matchId, since).length,
    lastSeq: match.state?.seq ?? 0,
  }));
  hub.join(matchId, ws);
  ws.on('close', () => hub.leave(matchId, ws));
  ws.on('error', () => hub.leave(matchId, ws));
});

// ---- boot -----------------------------------------------------------------------
store.ensureMatch({
  id: 'demo',
  title: 'Krikbuzz Live Demo — Super Kings vs Royal Strikers',
  teams: ['Super Kings', 'Royal Strikers'],
  format: 'T20',
});
seedAdmin();
if (process.env.DISABLE_DEMO_SIM !== '1') simulator.start('demo');

server.listen(PORT, () => {
  console.log(`Krikbuzz Live listening on http://localhost:${PORT} (ws: /ws)`);
  console.log(`LLM: ${llmEnabled() ? 'configured' : 'fallback mode (deterministic, data-grounded)'}`);
});

const flushAndExit = () => { store.flush(); process.exit(0); };
process.on('SIGINT', flushAndExit);
process.on('SIGTERM', flushAndExit);
setInterval(() => store.flush(), 15000).unref?.();
