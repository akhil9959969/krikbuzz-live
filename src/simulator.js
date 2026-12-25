'use strict';

// The ball simulator the brief asks us to build ourselves.
//
// It produces a deterministic 20-over match (innings 1, then a chase) and plays
// it out one delivery at a time, forever: when the second innings ends the
// match loops back to the start with a new cycle number.
//
// Deterministic matters for two reasons:
//   1. the tests can assert exact outcomes, and
//   2. AI commentary can be generated once per over and cached, because the
//      same over produces the same six deliveries every cycle.

const config = require('./config');
const db = require('./db');

const TEAMS = { home: 'Krikbuzz XI', away: 'Challengers XI' };

const BATTERS = [
  'R. Sharma', 'A. Iyer', 'K. Nair', 'S. Menon', 'V. Rao',
  'D. Patel', 'M. Khan', 'T. Reddy', 'J. Fernandes', 'H. Singh', 'P. Kumar'
];

const BOWLERS = ['B. Kumar', 'N. Ahmed', 'S. Chahal', 'R. Jadeja', 'M. Shami'];

const WICKET_TYPES = ['caught', 'bowled', 'lbw', 'run out', 'stumped'];

const OVERS_PER_INNINGS = 20;

// Small deterministic random number generator (mulberry32).
// Same seed = same match, every time, on every machine.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// What happens on one delivery, decided by a single random roll.
function pickOutcome(roll) {
  if (roll < 0.3) return { runs: 0, extras: 0, isWicket: false, legal: true };
  if (roll < 0.58) return { runs: 1, extras: 0, isWicket: false, legal: true };
  if (roll < 0.68) return { runs: 2, extras: 0, isWicket: false, legal: true };
  if (roll < 0.7) return { runs: 3, extras: 0, isWicket: false, legal: true };
  if (roll < 0.83) return { runs: 4, extras: 0, isWicket: false, legal: true };
  if (roll < 0.89) return { runs: 6, extras: 0, isWicket: false, legal: true };
  if (roll < 0.945) return { runs: 0, extras: 0, isWicket: true, legal: true };
  if (roll < 0.958) return { runs: 0, extras: 1, isWicket: false, legal: false, extraType: 'wide' };
  if (roll < 0.968) return { runs: 0, extras: 1, isWicket: false, legal: false, extraType: 'no ball' };
  return { runs: 0, extras: 0, isWicket: false, legal: true };
}

function oversText(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

// Which prediction bucket a total of runs in an over falls into.
function bucketFor(runs) {
  if (runs <= 5) return '0-5';
  if (runs <= 10) return '6-10';
  return '11+';
}

// The buckets that score 3 points when the prediction is one away.
const NEIGHBOURS = {
  '0-5': ['6-10'],
  '6-10': ['0-5', '11+'],
  '11+': ['6-10']
};

// 10 points for the exact bucket, 3 for a neighbouring one, 0 otherwise.
function pointsFor(predictedBucket, actualBucket) {
  if (predictedBucket === actualBucket) return 10;
  if ((NEIGHBOURS[actualBucket] || []).includes(predictedBucket)) return 3;
  return 0;
}

// Builds one innings. Pure function: no database, no clock, no randomness
// outside the seed. That is what makes it testable.
function buildInnings({ seed, innings, target }) {
  const rand = mulberry32(seed);
  const deliveries = [];

  let legalBalls = 0;
  let wickets = 0;
  let runs = 0;
  let striker = 0;
  let nonStriker = 1;
  let nextBatter = 2;

  const inningsOver = () => wickets >= 10 || legalBalls >= OVERS_PER_INNINGS * 6 || (target !== null && runs >= target);

  for (let over = 1; over <= OVERS_PER_INNINGS && !inningsOver(); over++) {
    const bowler = BOWLERS[(over - 1) % BOWLERS.length];
    let legalInOver = 0;
    let ballInOver = 0;

    while (legalInOver < 6 && !inningsOver()) {
      const outcome = pickOutcome(rand());
      const wicketType = outcome.isWicket
        ? WICKET_TYPES[Math.floor(rand() * WICKET_TYPES.length)]
        : null;

      ballInOver++;
      const batter = BATTERS[striker];

      if (outcome.legal) {
        legalInOver++;
        legalBalls++;
      }
      runs += outcome.runs + outcome.extras;

      const delivery = {
        innings,
        over,
        ball: Math.min(legalInOver + (outcome.legal ? 0 : 1), 6) || 1,
        ballInOver,
        legal: outcome.legal,
        extraType: outcome.extraType || null,
        batter,
        bowler,
        runs: outcome.runs,
        extras: outcome.extras,
        isWicket: outcome.isWicket,
        wicketType,
        scoreRuns: runs,
        scoreWickets: wickets,
        oversText: oversText(legalBalls)
      };

      if (outcome.isWicket) {
        wickets++;
        delivery.scoreWickets = wickets;
        if (nextBatter < BATTERS.length) {
          striker = nextBatter;
          nextBatter++;
        }
      } else if (outcome.legal && outcome.runs % 2 === 1) {
        // odd runs change ends
        const swap = striker;
        striker = nonStriker;
        nonStriker = swap;
      }

      deliveries.push(delivery);
    }

    // end of the over: the other batter faces next
    const swap = striker;
    striker = nonStriker;
    nonStriker = swap;
  }

  return { innings, deliveries, total: runs, wickets, legalBalls };
}

// The whole match: innings 1, then innings 2 chasing a target of first + 1.
function buildMatchPlan(seed = config.simSeed) {
  const first = buildInnings({ seed, innings: 1, target: null });
  const target = first.total + 1;
  const second = buildInnings({ seed: seed + 1, innings: 2, target });
  return {
    teams: TEAMS,
    target,
    innings: [first, second],
    all: [...first.deliveries, ...second.deliveries]
  };
}

// A dull but correct line, used whenever the model is unavailable or the
// daily budget is spent. The feed must never wait on an LLM.
function templateCommentary(delivery) {
  const head = `${delivery.bowler} to ${delivery.batter}`;
  if (delivery.isWicket) {
    return `${head}, OUT! ${delivery.wicketType}. ${delivery.scoreRuns}/${delivery.scoreWickets} after ${delivery.oversText}.`;
  }
  if (delivery.extras) {
    return `${head}, ${delivery.extraType || 'extra'}, one run added. ${delivery.scoreRuns}/${delivery.scoreWickets} after ${delivery.oversText}.`;
  }
  const words = { 0: 'no run', 1: 'single taken', 2: 'two runs', 3: 'three runs', 4: 'FOUR!', 6: 'SIX!' };
  return `${head}, ${words[delivery.runs] || `${delivery.runs} runs`}. ${delivery.scoreRuns}/${delivery.scoreWickets} after ${delivery.oversText}.`;
}

function toBallPayload(delivery, { seq, cycle, commentary, ts }) {
  const ballsBowled = Math.floor(Number(delivery.oversText.split('.')[0])) * 6 + Number(delivery.oversText.split('.')[1]);
  const runRate = ballsBowled > 0 ? Number(((delivery.scoreRuns / ballsBowled) * 6).toFixed(2)) : 0;
  return {
    seq,
    matchId: config.demoMatchId,
    cycle,
    innings: delivery.innings,
    over: delivery.over,
    ball: delivery.ball,
    legal: delivery.legal,
    batter: delivery.batter,
    bowler: delivery.bowler,
    runs: delivery.runs,
    extras: delivery.extras,
    isWicket: delivery.isWicket,
    wicketType: delivery.wicketType,
    score: {
      runs: delivery.scoreRuns,
      wickets: delivery.scoreWickets,
      overs: delivery.oversText,
      runRate
    },
    // Guard: a non-string here would reach the browser as an object.
    commentary: typeof commentary === 'string' && commentary.trim() ? commentary : templateCommentary(delivery),
    ts: ts || new Date().toISOString()
  };
}

class Simulator {
  constructor({ hub, llm, seed = config.simSeed, intervalMs = config.ballIntervalMs }) {
    this.hub = hub;
    this.llm = llm;
    this.seed = seed;
    this.intervalMs = intervalMs;
    this.matchId = config.demoMatchId;
    this.plan = buildMatchPlan(seed);
    this.index = 0;
    this.cycle = 1;
    this.timer = null;
    this.busy = false;
    this.overCommentary = new Map(); // "innings:over" -> array of lines
  }

  async ensureMatch() {
    await db.query(
      `INSERT INTO matches (id, name, status) VALUES ($1, $2, 'live')
       ON CONFLICT (id) DO NOTHING`,
      [this.matchId, `${TEAMS.home} vs ${TEAMS.away}`]
    );
    await db.query(
      `INSERT INTO sim_state (match_id, cycle, plan_index) VALUES ($1, 1, 0)
       ON CONFLICT (match_id) DO NOTHING`,
      [this.matchId]
    );
  }

  async start() {
    await this.ensureMatch();

    // Resume where the previous process stopped, so a restart does not reset
    // the match the fans are watching.
    const state = await db.one('SELECT cycle, plan_index FROM sim_state WHERE match_id = $1', [this.matchId]);
    if (state) {
      this.cycle = state.cycle;
      this.index = Math.min(state.plan_index, this.plan.all.length);
    }

    // The sequence counter lives in memory from here on. Reading it once at
    // startup means a ball no longer waits for a database round trip before it
    // reaches the fans; the write catches up a moment later.
    const seqRow = await db.one('SELECT seq FROM matches WHERE id = $1', [this.matchId]);
    this.seq = seqRow && Number.isFinite(Number(seqRow.seq)) ? Number(seqRow.seq) : 0;

    this.timer = setInterval(() => {
      this.tick().catch((err) => console.error('[sim] tick failed:', err.message));
    }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();

    console.log(`[sim] match "${this.matchId}" running, ball every ${this.intervalMs}ms, resuming at ball ${this.index + 1} of cycle ${this.cycle}`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Which over can fans still predict? The one about to be bowled.
  nextOver() {
    const delivery = this.plan.all[this.index];
    if (!delivery) return null;
    return { innings: delivery.innings, over: delivery.over };
  }

  currentState() {
    const delivery = this.plan.all[Math.max(0, this.index - 1)];
    if (!delivery) {
      return { innings: 1, over: 1, ball: 0, score: { runs: 0, wickets: 0, overs: '0.0', runRate: 0 } };
    }
    return {
      innings: delivery.innings,
      over: delivery.over,
      ball: delivery.ball,
      score: {
        runs: delivery.scoreRuns,
        wickets: delivery.scoreWickets,
        overs: delivery.oversText,
        runRate: Number(((delivery.scoreRuns / Math.max(1, Number(delivery.oversText.split('.')[0]) * 6 + Number(delivery.oversText.split('.')[1]))) * 6).toFixed(2))
      }
    };
  }

  async tick() {
    if (this.busy) return null; // never let two ticks overlap
    this.busy = true;
    try {
      if (this.index >= this.plan.all.length) {
        await this.startNewCycle();
        return null;
      }

      const delivery = this.plan.all[this.index];
      const previous = this.index > 0 ? this.plan.all[this.index - 1] : null;
      const next = this.plan.all[this.index + 1];

      const overStarted = !previous || previous.innings !== delivery.innings || previous.over !== delivery.over;
      if (overStarted) this.prefetchCommentary(delivery.innings, delivery.over);

      const commentary = this.commentaryFor(delivery);

      // Sequence, payload and broadcast happen in memory, in that order, so the
      // fan waits for nothing. The row is written immediately afterwards and the
      // ring buffer in the hub covers the moment before it lands.
      this.seq += 1;
      const ball = toBallPayload(delivery, {
        seq: this.seq,
        cycle: this.cycle,
        commentary,
        ts: new Date().toISOString()
      });
      this.hub.broadcastBall(ball);
      this.persistBall(ball, delivery);

      this.index++;
      // Bookkeeping for restarts. It does not hold up the ball.
      db.query(
        'UPDATE sim_state SET cycle = $2, plan_index = $3, updated_at = now() WHERE match_id = $1',
        [this.matchId, this.cycle, this.index]
      ).catch((error) => console.error('[sim] sim_state update failed:', error.message));

      this.hub.broadcastBall(ball);

      const overEnded = !next || next.innings !== delivery.innings || next.over !== delivery.over;
      if (overEnded) {
        this.scoreOver(delivery.innings, delivery.over)
          .catch((error) => console.error('[sim] scoring failed:', error.message));
        // start the next over's commentary now, so it is ready before the
        // first ball of that over is bowled
        if (next) this.prefetchCommentary(next.innings, next.over);
      }

      const inningsEnded = !next || next.innings !== delivery.innings;
      if (inningsEnded) await this.onInningsEnd(delivery.innings);

      if (this.index % 60 === 0) {
        setImmediate(() => this.prune().catch((error) => console.error('[sim] prune failed:', error.message)));
      }
      return ball;
    } finally {
      this.busy = false;
    }
  }

  async startNewCycle() {
    this.cycle += 1;
    this.index = 0;
    await db.query(
      'UPDATE sim_state SET cycle = $2, plan_index = 0, updated_at = now() WHERE match_id = $1',
      [this.matchId, this.cycle]
    );
    await db.query('UPDATE matches SET cycle = $2 WHERE id = $1', [this.matchId, this.cycle]);
    this.hub.broadcast({ type: 'newcycle', matchId: this.matchId, cycle: this.cycle });
    console.log(`[sim] match looped, now cycle ${this.cycle}`);
  }

  // Writing the ball is bookkeeping now: it happens after the fans already have
  // it. A failure is retried once and logged; the hub's ring buffer keeps replay
  // working in the meantime.
  persistBall(ball, delivery) {
    const write = () => db.query(
      `INSERT INTO balls (match_id, seq, cycle, innings, over_no, ball_no, legal, batter, bowler,
                          runs, extras, is_wicket, wicket_type, score_runs, score_wickets, overs_text, commentary, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (match_id, seq) DO NOTHING`,
      [
        this.matchId, ball.seq, this.cycle, delivery.innings, delivery.over, delivery.ball, delivery.legal,
        delivery.batter, delivery.bowler, delivery.runs, delivery.extras, delivery.isWicket,
        delivery.wicketType, delivery.scoreRuns, delivery.scoreWickets, delivery.oversText, ball.commentary,
        ball.ts
      ]
    ).then(() => db.query('UPDATE matches SET seq = $2 WHERE id = $1 AND seq < $2', [this.matchId, ball.seq]));

    write().catch(() => {
      setTimeout(() => {
        write().catch((error) => console.error('[sim] could not store ball', ball.seq, error.message));
      }, 250);
    });
  }

  // Commentary is generated one call per over (six lines) and cached forever,
  // because the same over repeats every cycle.
  prefetchCommentary(innings, over) {
    const key = `${innings}:${over}`;
    if (this.overCommentary.has(key)) return;

    const deliveries = this.plan.all.filter((d) => d.innings === innings && d.over === over);
    this.overCommentary.set(key, null); // mark as requested

    this.llm
      .commentaryLines(deliveries, { teams: TEAMS, target: this.plan.target })
      .then((lines) => {
        if (Array.isArray(lines) && lines.length) this.overCommentary.set(key, lines);
      })
      .catch(() => {
        // stay null for now (template lines are used) and let a later loop retry
        this.overCommentary.delete(key);
      });
  }

  commentaryFor(delivery) {
    const key = `${delivery.innings}:${delivery.over}`;
    const lines = this.overCommentary.get(key);
    if (Array.isArray(lines) && lines[delivery.ballInOver - 1]) return lines[delivery.ballInOver - 1];
    return templateCommentary(delivery);
  }

  // Scores every prediction for the over that just finished:
  // 10 points for the exact bucket, 3 for a neighbouring one, 0 otherwise.
  async scoreOver(innings, over) {
    const deliveries = this.plan.all.filter((d) => d.innings === innings && d.over === over);
    if (!deliveries.length) return;
    const overRuns = deliveries.reduce((sum, d) => sum + d.runs + d.extras, 0);
    const bucket = bucketFor(overRuns);

    // Scoring happens in plain JavaScript (pointsFor) rather than in SQL so the
    // rule can be unit tested without a database.
    const pending = await db.query(
      `SELECT id, bucket FROM predictions
        WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_no = $4 AND points IS NULL`,
      [this.matchId, this.cycle, innings, over]
    );

    for (const row of pending.rows) {
      const points = pointsFor(row.bucket, bucket);
      await db.query('UPDATE predictions SET points = $2, correct = $3 WHERE id = $1', [
        row.id,
        points,
        row.bucket === bucket
      ]);
    }

    this.hub.broadcast({
      type: 'over',
      matchId: this.matchId,
      innings,
      over,
      runs: overRuns,
      bucket,
      cycle: this.cycle
    });
  }

  async onInningsEnd(innings) {
    const data = this.plan.innings[innings - 1];
    if (!data) return;
    const summary = await this.llm.inningsSummary({
      innings,
      total: data.total,
      wickets: data.wickets,
      overs: oversText(data.legalBalls),
      target: this.plan.target,
      teams: TEAMS
    });
    this.hub.broadcast({ type: 'summary', matchId: this.matchId, innings, summary });
  }

  // Keeps the database small enough for a free 500 MB plan. The demo runs 24/7,
  // so without this it would grow by ~28,800 rows a day forever.
  async prune() {
    await db.query(
      `DELETE FROM balls WHERE match_id = $1 AND seq <= (
         SELECT COALESCE(MIN(seq), 0) FROM (
           SELECT seq FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT $2
         ) newest
       )`,
      [this.matchId, config.retentionBalls]
    );
    await db.query(
      `DELETE FROM chat_messages WHERE match_id = $1 AND id <= (
         SELECT COALESCE(MIN(id), 0) FROM (
           SELECT id FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT $2
         ) newest
       )`,
      [this.matchId, config.retentionChat]
    );
  }
}

module.exports = {
  Simulator,
  buildMatchPlan,
  buildInnings,
  bucketFor,
  templateCommentary,
  toBallPayload,
  oversText,
  pointsFor,
  NEIGHBOURS,
  TEAMS,
  BATTERS,
  BOWLERS
};
