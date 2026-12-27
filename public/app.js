// Krikbuzz Live client: mobile-first match centre with live WebSocket feed,
// reconnect-with-last-seq catch-up, predictions, leaderboard, chat and Ask.
const state = {
  token: localStorage.getItem('kb_token') || null,
  user: null,
  match: null,
  matchId: 'demo',
  lastSeq: 0,
  ws: null,
  wsRetry: 0,
  feedBalls: [],
  lastSix: [],
  commentaryBySeq: {},
  predictedKey: null,
};

const $ = (sel) => document.querySelector(sel);
const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'content-type': 'application/json',
      ...(state.token ? { authorization: `Bearer ${state.token}` } : {}),
      ...(opts.headers || {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
};

function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 3500);
}

// ---- auth UI -----------------------------------------------------------------
function openAuth() { $('#authModal').classList.remove('hidden'); $('#loginEmail')?.focus(); }
function closeAuth() { $('#authModal').classList.add('hidden'); }
function switchAuth(which) {
  const login = which === 'login';
  $('#loginForm').classList.toggle('hidden', !login);
  $('#signupForm').classList.toggle('hidden', login);
  $('#tabLogin').classList.toggle('active', login);
  $('#tabSignup').classList.toggle('active', !login);
}
async function doLogin(e) {
  e.preventDefault();
  try {
    const d = await api('/api/auth/login', { method: 'POST', body: { email: $('#loginEmail').value, password: $('#loginPass').value } });
    saveSession(d.token, d.user);
    closeAuth();
  } catch (err) { $('#authMsg').textContent = err.message; $('#authMsg').className = 'msg err'; }
  return false;
}
async function doSignup(e) {
  e.preventDefault();
  try {
    const d = await api('/api/auth/signup', { method: 'POST', body: { name: $('#suName').value, email: $('#suEmail').value, password: $('#suPass').value } });
    saveSession(d.token, d.user);
    closeAuth();
  } catch (err) { $('#authMsg').textContent = err.message; $('#authMsg').className = 'msg err'; }
  return false;
}
function saveSession(token, user) {
  state.token = token; state.user = user;
  localStorage.setItem('kb_token', token);
  renderAuth();
}
function logout() {
  state.token = null; state.user = null;
  localStorage.removeItem('kb_token');
  renderAuth();
}
function renderAuth() {
  const btn = $('#authBtn');
  if (state.user) {
    btn.textContent = `${state.user.name} · ${state.user.role === 'admin' ? 'admin' : 'fan'}`;
    btn.onclick = logout;
    $('#adminBtn').classList.toggle('hidden', state.user.role !== 'admin');
  } else {
    btn.textContent = 'Sign in';
    btn.onclick = openAuth;
    $('#adminBtn').classList.add('hidden');
  }
}

async function toggleSim() {
  const running = $('#adminBtn').textContent.includes('on');
  try {
    await api(`/api/matches/${state.matchId}/simulate`, { method: 'POST', body: { action: running ? 'stop' : 'start' } });
    $('#adminBtn').textContent = `Sim: ${running ? 'off' : 'on'}`;
  } catch (err) { toast(err.message); }
}

// ---- tabs ---------------------------------------------------------------------
document.querySelectorAll('.tab[data-tab]').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab[data-tab]').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
    document.querySelectorAll('.tab[data-tab]').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === tab.dataset.tab));
    if (tab.dataset.tab === 'board') loadBoard();
    if (tab.dataset.tab === 'chat') loadChat();
  });
});

// ---- scoreboard + feed ----------------------------------------------------------
function ballBadge(b) {
  if (b.wicket) return `<span class="badge w">W</span>`;
  if (b.extra) return `<span class="badge">${b.extra === 'wide' ? 'wd' : 'nb'}+1</span>`;
  if (b.batRuns === 6) return '<span class="badge six">6</span>';
  if (b.batRuns === 4) return '<span class="badge four">4</span>';
  return `<span class="badge">${b.runs}</span>`;
}
function renderScoreboard() {
  const m = state.match;
  if (!m || !m.score) return;
  $('#teamsRow').innerHTML = `${m.teams[0]} vs ${m.teams[1]} · innings ${m.innings ?? 1} · <span class="highlight">${m.status}</span>`;
  $('#score').innerHTML = `${m.score.runs}<span>/${m.score.wickets}</span> <span class="overs">(${m.score.overs})</span>`;
  $('#scoreMeta').textContent = `overs ${m.score.overs} · CRR ${m.score.runRate}`;
  const target = m.target;
  $('#targetBox').classList.toggle('hidden', !target);
  if (target) $('#targetBox').textContent = `Target ${target} · needs ${Math.max(target - m.score.runs, 0)} to win`;
  const chips = state.lastSix.map((b) =>
    `<span class="chipball ${b.wicket ? 'w' : b.batRuns >= 4 ? 'six' : ''}">${b.wicket ? 'W' : b.extra ? (b.extra === 'wide' ? 'wd' : 'nb') : b.runs}</span>`);
  $('#lastBalls').innerHTML = chips.join('');
}
function renderFeed() {
  const items = state.feedBalls.slice(-40).reverse().map((b) => `
    <li>
      <div class="ov">${b.over}.${b.ballInOver}<br />#${b.seq}</div>
      <div>
        <div class="res">${ballBadge(b)} <span class="runs">${b.wicket ? 'wicket!' : b.extra ? b.extra : b.batRuns + (b.batRuns === 1 ? ' run' : ' runs')}</span> · ${b.batter} vs ${b.bowler}</div>
        <div class="com">${state.commentaryBySeq[b.seq] || b.commentary || ''}</div>
      </div>
    </li>`).join('');
  $('#feedList').innerHTML = items || '<li class="muted">Waiting for the first ball…</li>';
}

// ---- websocket with reconnect + catch-up ----------------------------------------
function connectWS() {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?matchId=${state.matchId}&since=${state.lastSeq}`;
  const ws = new WebSocket(url);
  state.ws = ws;
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'ball') {
      state.feedBalls.push(msg);
      if (state.feedBalls.length > 200) state.feedBalls.splice(0, state.feedBalls.length - 200);
      state.lastSix.push(msg);
      if (state.lastSix.length > 6) state.lastSix.shift();
      state.lastSeq = msg.seq;
      state.match = {
        ...(state.match || {}),
        teams: [msg.battingTeam, msg.bowlingTeam],
        innings: msg.innings,
        score: msg.score,
        target: msg.target,
        status: 'live',
      };
      renderScoreboard();
      renderFeed();
      updatePredictContext();
    } else if (msg.type === 'commentary') {
      state.commentaryBySeq[msg.seq] = msg.text;
      renderFeed();
    } else if (msg.type === 'chat') {
      appendChat(msg.message);
    } else if (msg.type === 'leaderboard') {
      state.leaderboard = msg.leaderboard;
      renderBoard(state.leaderboard);
    } else if (msg.type === 'over-scored') {
      toast(`Over ${msg.over}: ${msg.runs} runs — bucket ${msg.bucket}`);
      state.predictedKey = null;
      updatePredictContext();
    } else if (msg.type === 'over-end') {
      state.predictedKey = null;
      updatePredictContext();
    } else if (msg.type === 'innings-summary') {
      toast(`Innings ${msg.innings} ended: ${msg.highlights[0]}`);
    } else if (msg.type === 'ask-answer') {
      showAnswer(msg.answer);
    }
  };
  ws.onclose = () => {
    state.wsRetry = Math.min(state.wsRetry + 1, 6);
    setTimeout(connectWS, 500 * state.wsRetry);
  };
  ws.onopen = () => { state.wsRetry = 0; };
}

// ---- predictions ------------------------------------------------------------------
function predictKey() {
  const m = state.match;
  const next = m?.nextOver || (m && m.innings ? { innings: m.innings, over: (parseInt(m.score?.overs || '0.0', 10)) + 1 } : null);
  return next ? `${next.innings}:${next.over}` : null;
}
function updatePredictContext() {
  const key = predictKey();
  if (!key) return;
  const [innings, over] = key.split(':');
  $('#predictCtx').textContent = `Innings ${innings}, over ${over}: how many runs come off this over?`;
  document.querySelectorAll('.bucket').forEach((b) => (b.disabled = !state.user || state.predictedKey === key));
}
async function predict(bucket) {
  const key = predictKey();
  if (!key || !state.user) { toast('Sign in to predict'); return; }
  const [innings, over] = key.split(':').map(Number);
  try {
    await api(`/api/matches/${state.matchId}/predictions`, {
      method: 'POST',
      body: { innings, over, bucket },
    });
    state.predictedKey = key;
    $('#predictMsg').textContent = `Locked in: ${bucket} runs for over ${over}.`;
    $('#predictMsg').className = 'msg ok';
    updatePredictContext();
  } catch (err) {
    $('#predictMsg').textContent = err.message;
    $('#predictMsg').className = 'msg err';
  }
}

// ---- leaderboard ---------------------------------------------------------------------
async function loadBoard() {
  try { renderBoard((await api(`/api/matches/${state.matchId}/leaderboard`)).leaderboard); }
  catch { $('#boardTable').innerHTML = '<p class="muted">Could not load leaderboard.</p>'; }
}
function renderBoard(rows) {
  if (!rows || rows.length === 0) {
    $('#boardTable').innerHTML = '<p class="muted">No points yet — be the first to predict an over.</p>';
    return;
  }
  $('#boardTable').innerHTML = `<table class="board">
    <thead><tr><th>#</th><th>Fan</th><th>Exact</th><th>Close</th><th>Pts</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td>${r.rank}</td><td>${escapeHtml(r.name)}</td><td>${r.exact}</td><td>${r.close}</td><td class="pts">${r.points}</td></tr>`).join('')}</tbody>
  </table>`;
}

// ---- chat ------------------------------------------------------------------------------
async function loadChat() {
  try {
    const { messages } = await api(`/api/matches/${state.matchId}/chat`);
    $('#chatLog').innerHTML = '';
    messages.forEach(appendChat);
  } catch { /* leave log empty */ }
}
function appendChat(message) {
  const log = $('#chatLog');
  const div = document.createElement('div');
  div.className = 'chatmsg';
  const time = new Date(message.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  div.innerHTML = `<b>${escapeHtml(message.name)}</b>: ${escapeHtml(message.text)}<span class="t">${time}</span>`;
  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}
async function sendChat(e) {
  e.preventDefault();
  const input = $('#chatInput');
  const text = input.value.trim();
  if (!text) return false;
  if (!state.user) { toast('Sign in to chat'); return false; }
  try {
    await api(`/api/matches/${state.matchId}/chat`, { method: 'POST', body: { text } });
    input.value = '';
    $('#chatMsg').textContent = '';
  } catch (err) {
    $('#chatMsg').textContent = err.message;
    $('#chatMsg').className = 'msg err';
  }
  return false;
}

// ---- ask the match -----------------------------------------------------------------------
function showAnswer(answer) {
  $('#askAnswer').innerHTML = `<p>${escapeHtml(answer)}</p>`;
}
function quickAsk(q) { $('#askInput').value = q; sendAsk({ preventDefault: () => {} }); }
async function sendAsk(e) {
  e.preventDefault?.();
  const question = $('#askInput').value.trim();
  if (!question) return false;
  $('#askAnswer').innerHTML = '<p class="muted">Thinking from the recorded data…</p>';
  try {
    const { answer } = await api(`/api/matches/${state.matchId}/ask`, { method: 'POST', body: { question } });
    showAnswer(answer);
    $('#askInput').value = '';
  } catch (err) {
    showAnswer(err.message);
  }
  return false;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- boot -----------------------------------------------------------------------------------
(async function boot() {
  renderAuth();
  try {
    const { matches } = await api('/api/matches');
    const match = matches.find((m) => m.id === state.matchId) || matches[0];
    if (match) {
      state.match = match;
      state.matchId = match.id;
      state.lastSeq = match.lastSeq || 0;
      $('#adminBtn').textContent = `Sim: ${match.simulating ? 'on' : 'off'}`;
    }
    const { balls } = await api(`/api/matches/${state.matchId}/balls?since=0`);
    state.feedBalls = balls;
    state.lastSix = balls.slice(-6);
    state.lastSeq = balls.at(-1)?.seq || state.lastSeq;
    renderScoreboard();
    renderFeed();
    updatePredictContext();
    await loadChat();
    await loadBoard();
  } catch (err) {
    $('#teamsRow').innerHTML = `<span class="msg err">Could not reach the match centre: ${escapeHtml(err.message)}</span>`;
  }
  if (state.token) {
    try { state.user = (await api('/api/auth/me')).user; renderAuth(); }
    catch { state.token = null; localStorage.removeItem('kb_token'); renderAuth(); }
  }
  connectWS();
})();
