import fs from 'node:fs';
import path from 'node:path';

// Simple durable JSON store. All state lives in memory for speed and is
// flushed to disk atomically (temp file + rename) with debouncing.
export class Store {
  #dirty = false;
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'db.json');
    this.db = this.#load();
    this.#normalize();
    this.timer = null;
  }

  #load() {
    try {
      if (fs.existsSync(this.file)) {
        return JSON.parse(fs.readFileSync(this.file, 'utf8'));
      }
    } catch (err) {
      console.error('[store] failed to load db.json, starting fresh:', err.message);
    }
    return {};
  }

  #normalize() {
    const db = this.db;
    db.secret ||= Math.random().toString(36).slice(2) + Date.now().toString(36);
    db.seq ||= { user: 1, chat: 1 };
    db.users ??= [];
    db.matches ??= {};
    db.balls ??= {};
    db.predictions ??= {};
    db.scores ??= {};
    db.chat ??= {};
    db.targets ??= {};
  }

  markDirty() {
    this.#dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 750);
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.#dirty) return;
    this.#dirty = false;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.db));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error('[store] flush failed:', err.message);
    }
  }

  // ---- matches -------------------------------------------------------
  ensureMatch(meta) {
    if (!this.db.matches[meta.id]) {
      this.db.matches[meta.id] = {
        id: meta.id,
        title: meta.title,
        teams: meta.teams,
        format: meta.format || 'T20',
        createdAt: Date.now(),
        state: this.#freshState(meta.teams?.[0]?.batting !== false ? 1 : 1),
      };
      this.db.balls[meta.id] ??= [];
      this.db.predictions[meta.id] ??= {};
      this.db.scores[meta.id] ??= {};
      this.db.chat[meta.id] ??= [];
      this.markDirty();
    }
    return this.db.matches[meta.id];
  }

  #freshState(innings = 1) {
    return {
      innings,
      overIndex: 0,          // overs completed in this innings (0-based next over)
      legalBalls: 0,          // legal deliveries this innings
      totalRuns: 0,
      totalWickets: 0,
      seq: 0,                 // monotonic per-match ball sequence
      batterIdx: 0,
      bowlerIdx: 0,
      status: 'live',
      inningsTotals: {},       // innings -> {runs, wickets, balls}
    };
  }

  match(id) { return this.db.matches[id]; }
  matchIds() { return Object.keys(this.db.matches); }

  state(id) { return this.db.matches[id]?.state; }

  // ---- balls ---------------------------------------------------------
  balls(matchId) {
    this.db.balls[matchId] ??= [];
    return this.db.balls[matchId];
  }

  pushBall(matchId, ball) {
    const arr = this.balls(matchId);
    arr.push(ball);
    if (arr.length > 3000) arr.splice(0, arr.length - 3000);
    this.markDirty();
    return ball;
  }

  ballsSince(matchId, since) {
    since = Number(since) || 0;
    return this.balls(matchId).filter((b) => b.seq > since);
  }

  // ---- predictions / scores -----------------------------------------
  predictions(matchId) {
    this.db.predictions[matchId] ??= {};
    return this.db.predictions[matchId];
  }

  scores(matchId) {
    this.db.scores[matchId] ??= {};
    return this.db.scores[matchId];
  }

  predictionKey(innings, over) { return `${innings}:${over}`; }

  prunePredictions(matchId, keepInnings, keepOverFrom) {
    const preds = this.predictions(matchId);
    for (const key of Object.keys(preds)) {
      const [inn, over] = key.split(':').map(Number);
      if (inn !== keepInnings || over < keepOverFrom - 8) delete preds[key];
    }
    this.markDirty();
  }

  // ---- chat ----------------------------------------------------------
  chat(matchId) {
    this.db.chat[matchId] ??= [];
    return this.db.chat[matchId];
  }

  pushChat(matchId, message) {
    const arr = this.chat(matchId);
    arr.push(message);
    if (arr.length > 500) arr.splice(0, arr.length - 500);
    this.markDirty();
    return message;
  }

  // ---- users ---------------------------------------------------------
  users() { return this.db.users; }

  addUser(user) {
    this.db.users.push(user);
    this.markDirty();
    return user;
  }

  findUserByEmail(email) {
    const e = String(email || '').toLowerCase().trim();
    return this.db.users.find((u) => u.email === e) || null;
  }

  findUserById(id) {
    return this.db.users.find((u) => u.id === id) || null;
  }

  // ---- innings targets -----------------------------------------------
  target(matchId, innings) { return this.db.targets[matchId]?.[innings] ?? null; }
  setTarget(matchId, innings, runs) {
    this.db.targets[matchId] ??= {};
    this.db.targets[matchId][innings] = runs;
    this.markDirty();
  }
}
