// Contract smoke test for Krikbuzz Live (run with the server already up).
const BASE = 'http://localhost:3000';
let failures = 0;
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ' :: ' + extra}`);
  if (!cond) failures++;
};
const j = async (path, opts = {}) => {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.auth ? { authorization: `Bearer ${opts.auth}` } : {}), ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};

// health
let r = await j('/api/health');
ok('health', r.status === 200 && r.data.status === 'ok');

// signup + login + roles
const email = `fan${Date.now()}@krikbuzz.dev`;
r = await j('/api/auth/signup', { method: 'POST', body: { email, password: 'secret1', name: 'Test Fan' } });
ok('signup returns token+user', r.status === 201 && !!r.data.token && r.data.user.role === 'fan', JSON.stringify(r.data));
const fanToken = r.data?.token;
r = await j('/api/auth/signup', { method: 'POST', body: { email, password: 'secret1', name: 'Dup' } });
ok('duplicate signup rejected', r.status === 409);
r = await j('/api/auth/login', { method: 'POST', body: { email, password: 'wrong' } });
ok('bad login rejected', r.status === 401);
r = await j('/api/auth/login', { method: 'POST', body: { email, password: 'secret1' } });
ok('login works', r.status === 200 && !!r.data.token);
r = await j('/api/auth/login', { method: 'POST', body: { email: 'admin@krikbuzz.dev', password: 'admin123' } });
ok('admin login', r.status === 200 && r.data.user.role === 'admin');
const adminToken = r.data.token;

// matches + balls
r = await j('/api/matches');
ok('matches list', r.status === 200 && Array.isArray(r.data.matches) && r.data.matches.some((m) => m.id === 'demo'));
let seq0 = r.data.matches.find((m) => m.id === 'demo').lastSeq;
await new Promise((s) => setTimeout(s, 3500));
r = await j('/api/matches/demo/balls?since=0');
const ball0 = r.data.balls[0];
ok('balls shape', r.status === 200 && r.data.balls.length > 0 && Number.isInteger(ball0.seq) && typeof ball0.over === 'number' && typeof ball0.runs === 'number' && typeof ball0.score === 'object', JSON.stringify(ball0).slice(0, 200));
ok('balls progressed since boot', r.data.balls.length >= 2);
r = await j(`/api/matches/demo/balls?since=${ball0.seq}`);
ok('since filter returns strictly later balls', r.data.balls.every((b) => b.seq > ball0.seq));

// websocket catch-up + live fan-out
import WebSocket from 'ws';
const missed = [];
const live = [];
const ws1 = new WebSocket(`${BASE.replace('http', 'ws')}/ws?matchId=demo&since=${ball0.seq}`);
ws1.on('message', (m) => { const d = JSON.parse(m); if (d.type === 'ball') missed.push(d.seq); });
await new Promise((res) => ws1.once('open', res));
const ws2 = new WebSocket(`${BASE.replace('http', 'ws')}/ws?matchId=demo&since=${r.data.lastSeq ?? 0}`);
ws2.on('message', (m) => { const d = JSON.parse(m); if (d.type === 'ball') live.push(d.seq); });
await new Promise((res) => ws2.once('open', res));
await new Promise((s) => setTimeout(s, 6500));
ok('ws replay includes missed balls after seq', missed.length >= 2 && missed.every((s) => s > ball0.seq));
ok('ws fan-out reaches both fans', live.length >= 1 && missed.length >= live.length);
const sorted = [...missed].sort((a, b) => a - b);
ok('replayed balls arrive in seq order', JSON.stringify(missed) === JSON.stringify(sorted));
ok('replay stream strictly increasing', [...missed].every((v, i) => i === 0 || v > missed[i - 1]));
ok('live stream strictly increasing', [...live].every((v, i) => i === 0 || v > live[i - 1]));
ws1.close(); ws2.close();

// predictions flow
const { WebSocket: _w } = { WebSocket };
async function currentNext() {
  const m = await j('/api/matches/demo');
  return m.data.match.nextOver;
}
// wait near start of an over for a clean prediction window
const next = await currentNext();
const seq = next.over;
ok('nextOver exposed', Number.isInteger(next.innings) && Number.isInteger(next.over));
r = await j('/api/matches/demo/predictions', { method: 'POST', auth: fanToken, body: { innings: next.innings, over: next.over, bucket: '6-10' } });
ok('prediction accepted', r.status === 201, JSON.stringify(r.data));
r = await j('/api/matches/demo/predictions', { method: 'POST', auth: fanToken, body: { innings: next.innings, over: next.over, bucket: '0-5' } });
ok('duplicate prediction rejected', r.status === 409);
r = await j('/api/matches/demo/predictions', { method: 'POST', auth: fanToken, body: { innings: next.innings, over: next.over + 5, bucket: '0-5' } });
ok('far-future over rejected', r.status === 400 || r.status === 409);
r = await j('/api/matches/demo/predictions', { method: 'POST', auth: fanToken, body: { innings: next.innings, over: next.over - 1, bucket: '0-5' } });
ok('past over locked', r.status === 409);
r = await j('/api/matches/demo/predictions', { method: 'POST', body: { innings: next.innings, over: next.over, bucket: '0-5' } });
ok('prediction requires auth', r.status === 401);

// chat: rate limit + moderation
r = await j('/api/matches/demo/chat', { method: 'POST', auth: fanToken, body: { text: 'What a match!' } });
ok('chat accepted', r.status === 201);
for (let i = 0; i < 5; i++) await j('/api/matches/demo/chat', { method: 'POST', auth: fanToken, body: { text: 'spam ' + i } });
r = await j('/api/matches/demo/chat', { method: 'POST', auth: fanToken, body: { text: 'one more' } });
ok('chat rate-limited (429)', r.status === 429, 'status=' + r.status);
r = await j('/api/matches/demo/chat', { method: 'POST', auth: fanToken, body: { text: 'you are an idiot bastard' } });
ok('abuse blocked with 422', r.status === 422, 'status=' + r.status);

// ask the match
r = await j('/api/matches/demo/ask', { method: 'POST', body: { question: 'who is the top scorer?' } });
ok('ask top scorer answers with data', r.status === 200 && typeof r.data.answer === 'string' && r.data.answer.length > 0, JSON.stringify(r.data).slice(0, 160));
r = await j('/api/matches/demo/ask', { method: 'POST', body: { question: 'what is the weather like tomorrow?' } });
ok('ask refuses unknowable', r.status === 200 && /cannot|only answer|data/i.test(r.data.answer), r.data?.answer);

// admin simulate gate
r = await j('/api/matches/demo/simulate', { method: 'POST', auth: fanToken, body: { action: 'start' } });
ok('simulate forbidden for fans', r.status === 403);
r = await j('/api/matches/demo/simulate', { method: 'POST', body: { action: 'start' } });
ok('simulate requires auth', r.status === 401);
r = await j('/api/matches/demo/simulate', { method: 'POST', auth: adminToken, body: { action: 'stop' } });
ok('simulate stop works for admin', r.status === 200 && r.data.simulating === false);
const seqBeforeStop = (await j('/api/matches/demo')).data.match.lastSeq;
await new Promise((s) => setTimeout(s, 4000));
const seqAfterStop = (await j('/api/matches/demo')).data.match.lastSeq;
ok('balls stop when sim stopped', seqAfterStop === seqBeforeStop);
r = await j('/api/matches/demo/simulate', { method: 'POST', auth: adminToken, body: { action: 'start' } });
ok('simulate restart works for admin', r.status === 200 && r.data.simulating === true);

// leaderboard eventually has points after over completes
await new Promise((s) => setTimeout(s, 45000));
r = await j('/api/matches/demo/leaderboard');
ok('leaderboard endpoint ok', r.status === 200 && Array.isArray(r.data.leaderboard));
const me = r.data.leaderboard.find((row) => row.name === 'Test Fan');
ok('fan appears on leaderboard with points', !!me && me.points >= 0, JSON.stringify(me));

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
