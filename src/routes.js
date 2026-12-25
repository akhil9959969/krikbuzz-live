'use strict';

// Every HTTP endpoint. The paths and field names here are the contract the
// brief gives us and must not be renamed.

const express = require('express');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const llm = require('./llm');
const { buildFacts } = require('./facts');
const { rowToBall } = require('./hub');

const BUCKETS = ['0-5', '6-10', '11+'];

// Express 4 does not catch rejected promises, so async handlers go through this.
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Answers that can be given straight from stored numbers when the model is
// unavailable. Same facts, no invention.
function answerFromFacts(question, s) {
  const q = question.toLowerCase();
  // Short keywords like "rr" must match as whole words, otherwise "tomorrow"
  // would be read as a question about the run rate.
  const has = (...words) =>
    words.some((w) => (w.length <= 3 ? new RegExp(`\\b${w}\\b`).test(q) : q.includes(w)));

  if (has('top scorer', 'highest scorer', 'most runs', 'best batter', 'leading run')) {
    if (!s.topScorer || s.topScorer.runs === null) return null;
    return `${s.topScorer.batter} is the top scorer this innings with ${s.topScorer.runs} runs off ${s.topScorer.balls} balls.`;
  }
  if (has('wicket', 'best bowler', 'bowling')) {
    if (!s.topBowler || !s.topBowler.wickets) return 'No bowler has taken a wicket yet in this innings.';
    return `${s.topBowler.bowler} has the most wickets this innings with ${s.topBowler.wickets}.`;
  }
  if (has('target', 'chase', 'need', 'required')) {
    if (!s.target) return 'There is no target yet: the first innings is still in progress.';
    return `The target is ${s.target}. ${s.runsNeeded} runs are needed from ${s.ballsRemaining} balls, a required rate of ${s.requiredRate} per over.`;
  }
  if (has('run rate', 'scoring rate', 'rr')) {
    return `The current run rate is ${s.runRate} runs per over.`;
  }
  if (has('six', 'four', 'boundar')) {
    return `This innings has ${s.fours} fours and ${s.sixes} sixes so far.`;
  }
  if (has('leaderboard', 'leader', 'points', 'prediction')) {
    if (!s.leader || s.leader.points === null) return 'Nobody has scored prediction points yet.';
    return `${s.leader.name} leads the prediction leaderboard with ${s.leader.points} points.`;
  }
  if (has('score', 'how many runs', 'current', 'overs', 'status')) {
    return `The score is ${s.runs}/${s.wickets} after ${s.overs} overs, a run rate of ${s.runRate} per over.`;
  }
  return null;
}

function createRouter({ hub, simulator }) {
  const router = express.Router();

  router.use(auth.attachUser);
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // --- health --------------------------------------------------------------

  router.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  // --- auth ----------------------------------------------------------------

  router.post(
    '/auth/signup',
    wrap(async (req, res) => {
      const body = req.body || {};
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      const name = typeof body.name === 'string' ? body.name.trim() : '';

      if (!auth.isValidEmail(email)) return res.status(400).json({ error: 'A valid email is required' });
      if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
      if (name.length < 2) return res.status(400).json({ error: 'Name must be at least 2 characters' });

      const existing = await db.one('SELECT id FROM users WHERE email = $1', [email]);
      if (existing) return res.status(409).json({ error: 'That email is already registered' });

      // New accounts are always fans. Admin is never handed out over the API.
      const row = await db.one(
        `INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, 'fan')
         RETURNING id, email, name, role`,
        [email, auth.hashPassword(password), name]
      );
      return res.status(201).json({ token: auth.signToken(row), user: auth.publicUser(row) });
    })
  );

  router.post(
    '/auth/login',
    wrap(async (req, res) => {
      const body = req.body || {};
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const password = typeof body.password === 'string' ? body.password : '';

      const row = await db.one('SELECT * FROM users WHERE email = $1', [email]);
      if (!row || !auth.verifyPassword(password, row.password_hash)) {
        return res.status(401).json({ error: 'Wrong email or password' });
      }
      return res.json({ token: auth.signToken(row), user: auth.publicUser(row) });
    })
  );

  router.get('/auth/me', auth.requireAuth, (req, res) => {
    res.json({ user: req.user });
  });

  // --- matches -------------------------------------------------------------

  router.get(
    '/matches',
    wrap(async (req, res) => {
      const matches = await db.query('SELECT id, name, status, seq, cycle FROM matches ORDER BY created_at ASC');
      const out = [];
      for (const match of matches.rows) {
        const last = await db.one(
          'SELECT * FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1',
          [match.id]
        );
        const first = await db.one(
          'SELECT MAX(score_runs) AS runs FROM balls WHERE match_id = $1 AND innings = 1 AND cycle = $2',
          [match.id, match.cycle]
        );
        const ball = last ? rowToBall(last) : null;
        out.push({
          id: match.id,
          name: match.name,
          status: match.status,
          seq: match.seq,
          cycle: match.cycle,
          innings: ball ? ball.innings : 1,
          target: first && first.runs ? first.runs + 1 : null,
          score: ball ? ball.score : { runs: 0, wickets: 0, overs: '0.0', runRate: 0 }
        });
      }
      res.json({ matches: out });
    })
  );

  // Every ball after a sequence number, oldest first (the shape the contract
  // asks for). ?order=desc is added for the app's first screen, which wants the
  // newest balls rather than the oldest.
  router.get(
    '/matches/:id/balls',
    wrap(async (req, res) => {
      const since = Number(req.query.since);
      const limit = Math.min(Math.max(Number(req.query.limit) || 60, 1), 500);
      const order = req.query.order === 'desc' ? 'DESC' : 'ASC';

      const rows = await db.query(
        `SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ${order} LIMIT $3`,
        [req.params.id, Number.isFinite(since) && since > 0 ? Math.floor(since) : 0, limit]
      );
      res.json({ balls: rows.rows.map(rowToBall) });
    })
  );

  // --- predictions ---------------------------------------------------------

  router.post(
    '/matches/:id/predictions',
    auth.requireAuth,
    wrap(async (req, res) => {
      const body = req.body || {};
      const innings = Number(body.innings);
      const over = Number(body.over);
      const bucket = typeof body.bucket === 'string' ? body.bucket.trim() : '';

      if (!BUCKETS.includes(bucket)) {
        return res.status(400).json({ error: 'bucket must be one of "0-5", "6-10" or "11+"' });
      }
      if (!Number.isInteger(innings) || innings < 1 || innings > 2) {
        return res.status(400).json({ error: 'innings must be 1 or 2' });
      }
      if (!Number.isInteger(over) || over < 1 || over > 20) {
        return res.status(400).json({ error: 'over must be between 1 and 20' });
      }

      const match = await db.one('SELECT id, cycle FROM matches WHERE id = $1', [req.params.id]);
      if (!match) return res.status(404).json({ error: 'Match not found' });

      // The over is open only while it is still the over about to be bowled.
      const next = simulator.nextOver();
      if (!next || next.innings !== innings || next.over !== over) {
        return res.status(409).json({ error: 'That over is locked', nextOver: next });
      }

      const existing = await db.one(
        'SELECT id FROM predictions WHERE match_id = $1 AND cycle = $2 AND user_id = $3 AND innings = $4 AND over_no = $5',
        [match.id, match.cycle, req.user.id, innings, over]
      );
      if (existing) {
        return res.status(409).json({ error: 'You already predicted this over' });
      }

      const row = await db.one(
        `INSERT INTO predictions (match_id, user_id, cycle, innings, over_no, bucket)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, innings, over_no, bucket, points, correct, created_at`,
        [match.id, req.user.id, match.cycle, innings, over, bucket]
      );

      hub.broadcast({
        type: 'prediction',
        matchId: match.id,
        user: req.user.name,
        innings,
        over,
        bucket
      });

      return res.status(201).json({
        prediction: {
          id: row.id,
          innings: row.innings,
          over: row.over_no,
          bucket: row.bucket,
          points: row.points,
          correct: row.correct
        }
      });
    })
  );

  router.get(
    '/matches/:id/predictions/me',
    auth.requireAuth,
    wrap(async (req, res) => {
      const match = await db.one('SELECT id, cycle FROM matches WHERE id = $1', [req.params.id]);
      if (!match) return res.status(404).json({ error: 'Match not found' });

      const next = simulator.nextOver();
      const current = next
        ? await db.one(
            'SELECT id, innings, over_no, bucket, points, correct FROM predictions WHERE match_id = $1 AND cycle = $2 AND user_id = $3 AND innings = $4 AND over_no = $5',
            [match.id, match.cycle, req.user.id, next.innings, next.over]
          )
        : null;

      const recent = await db.query(
        `SELECT innings, over_no, bucket, points, correct FROM predictions
          WHERE match_id = $1 AND user_id = $2 AND points IS NOT NULL
          ORDER BY id DESC LIMIT 5`,
        [match.id, req.user.id]
      );

      res.json({
        nextOver: next,
        prediction: current
          ? { id: current.id, innings: current.innings, over: current.over_no, bucket: current.bucket, points: current.points, correct: current.correct }
          : null,
        recent: recent.rows.map((r) => ({
          innings: r.innings,
          over: r.over_no,
          bucket: r.bucket,
          points: r.points,
          correct: r.correct
        }))
      });
    })
  );

  router.get(
    '/matches/:id/leaderboard',
    wrap(async (req, res) => {
      const rows = await db.query(
        `SELECT u.id, u.name,
                COALESCE(SUM(p.points), 0)::int AS points,
                COUNT(*) FILTER (WHERE p.correct)::int AS correct,
                COUNT(*)::int AS predictions
           FROM predictions p
           JOIN users u ON u.id = p.user_id
          WHERE p.match_id = $1 AND p.points IS NOT NULL
          GROUP BY u.id, u.name
          ORDER BY points DESC, correct DESC, u.name ASC
          LIMIT 50`,
        [req.params.id]
      );
      res.json({
        leaderboard: rows.rows.map((r) => ({
          userId: r.id,
          name: r.name,
          points: r.points,
          correct: r.correct,
          predictions: r.predictions
        }))
      });
    })
  );

  // --- chat ----------------------------------------------------------------

  // 5 messages per 10 seconds, counted in memory per user.
  const chatHits = new Map();

  function chatRateLimited(userId) {
    const now = Date.now();
    const recent = (chatHits.get(userId) || []).filter((t) => now - t < config.chatLimitWindowMs);
    if (recent.length >= config.chatLimitCount) {
      chatHits.set(userId, recent);
      return true;
    }
    recent.push(now);
    chatHits.set(userId, recent);
    return false;
  }

  router.get(
    '/matches/:id/chat',
    wrap(async (req, res) => {
      const rows = await db.query(
        `SELECT id, user_name, body, created_at FROM chat_messages
          WHERE match_id = $1 AND blocked = FALSE ORDER BY id DESC LIMIT 50`,
        [req.params.id]
      );
      res.json({
        messages: rows.rows
          .map((r) => ({ id: r.id, user: r.user_name, text: r.body, ts: r.created_at }))
          .reverse()
      });
    })
  );

  router.post(
    '/matches/:id/chat',
    auth.requireAuth,
    wrap(async (req, res) => {
      const text = typeof (req.body || {}).text === 'string' ? req.body.text.trim() : '';

      if (!text) return res.status(400).json({ error: 'Message text is required' });
      if (text.length > 300) return res.status(400).json({ error: 'Message must be 300 characters or fewer' });
      if (chatRateLimited(req.user.id)) {
        return res.status(429).json({ error: 'Slow down: 5 messages per 10 seconds' });
      }

      const verdict = await llm.moderate(text);

      if (verdict.blocked) {
        await db.query(
          'INSERT INTO chat_messages (match_id, user_id, user_name, body, blocked, reason) VALUES ($1, $2, $3, $4, TRUE, $5)',
          [req.params.id, req.user.id, req.user.name, text, verdict.reason]
        );
        // 422 is the status the brief asks for on a moderated message.
        return res.status(422).json({ error: 'Message blocked by moderation', reason: verdict.reason });
      }

      const row = await db.one(
        `INSERT INTO chat_messages (match_id, user_id, user_name, body)
         VALUES ($1, $2, $3, $4) RETURNING id, user_name, body, created_at`,
        [req.params.id, req.user.id, req.user.name, text]
      );

      const message = { id: row.id, user: row.user_name, text: row.body, ts: row.created_at };
      hub.broadcast({ type: 'chat', matchId: req.params.id, message });
      return res.status(201).json({ message });
    })
  );

  // --- ask the match -------------------------------------------------------

  const askHits = new Map();

  function askRateLimited(key) {
    const now = Date.now();
    const recent = (askHits.get(key) || []).filter((t) => now - t < config.askLimitWindowMs);
    if (recent.length >= config.askLimitCount) {
      askHits.set(key, recent);
      return true;
    }
    recent.push(now);
    askHits.set(key, recent);
    return false;
  }

  router.post(
    '/matches/:id/ask',
    wrap(async (req, res) => {
      const question = typeof (req.body || {}).question === 'string' ? req.body.question.trim() : '';
      if (!question) return res.status(400).json({ error: 'A question is required' });
      if (question.length > 300) return res.status(400).json({ error: 'Question must be 300 characters or fewer' });

      const key = req.user ? `user:${req.user.id}` : `ip:${req.ip}`;
      if (askRateLimited(key)) return res.status(429).json({ error: 'Too many questions, try again in a minute' });

      const facts = await buildFacts(req.params.id);
      if (!facts) return res.status(404).json({ error: 'Match not found' });

      const result = await llm.askTheMatch(question, facts.factsText);
      if (result.answer) return res.json({ answer: result.answer, source: 'ai' });

      const fallback = answerFromFacts(question, facts.summary);
      if (fallback) return res.json({ answer: fallback, source: 'facts' });

      return res.json({
        answer:
          'I can only answer from the stored match data, and that is not in it. Try asking about the score, the target, the top scorer, the bowlers or the last few balls.',
        source: 'refusal'
      });
    })
  );

  // --- admin ---------------------------------------------------------------

  router.post(
    '/matches/:id/simulate',
    auth.requireAdmin,
    wrap(async (req, res) => {
      const ball = await simulator.tick();
      res.json({ ok: true, ball });
    })
  );

  router.get(
    '/matches/:id/state',
    wrap(async (req, res) => {
      const match = await db.one('SELECT id, name, seq, cycle FROM matches WHERE id = $1', [req.params.id]);
      if (!match) return res.status(404).json({ error: 'Match not found' });
      res.json({
        match,
        simulator: simulator.currentState(),
        nextOver: simulator.nextOver(),
        connections: hub.stats().clients
      });
    })
  );

  // --- errors --------------------------------------------------------------

  router.use((req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  router.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    console.error('[api]', req.method, req.originalUrl, '-', err.message);
    if (res.headersSent) return;
    // A bad JSON body or an oversized one is the caller's mistake, not a crash.
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'Something went wrong on the server' : 'Invalid request body' });
  });

  return router;
}

module.exports = { createRouter, answerFromFacts, BUCKETS };
