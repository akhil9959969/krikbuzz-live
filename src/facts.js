'use strict';

// Builds the fact sheet that "Ask the Match" is allowed to use.
//
// The rule from the brief is: never invent a number. So the model is given a
// small block of facts computed straight from stored balls, and its answer is
// checked against those numbers before it is shown (see llm.js).

const db = require('./db');

const BALLS_PER_INNINGS = 120;

function oversToBalls(oversText) {
  const [overs, balls] = String(oversText || '0.0').split('.');
  return Number(overs) * 6 + Number(balls || 0);
}

async function buildFacts(matchId) {
  const match = await db.one('SELECT id, name, seq, cycle FROM matches WHERE id = $1', [matchId]);
  if (!match) return null;

  const last = await db.one(
    'SELECT * FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1',
    [matchId]
  );

  const innings = last ? last.innings : 1;
  const legalBalls = last ? oversToBalls(last.overs_text) : 0;
  const runs = last ? last.score_runs : 0;
  const wickets = last ? last.score_wickets : 0;

  // Only the current loop of the demo match counts, otherwise last cycle's
  // innings would be mixed into this cycle's target and averages.
  const cycle = match.cycle;
  const firstInnings = await db.one(
    'SELECT MAX(score_runs) AS runs FROM balls WHERE match_id = $1 AND innings = 1 AND cycle = $2',
    [matchId, cycle]
  );
  const target = firstInnings && firstInnings.runs ? firstInnings.runs + 1 : null;

  const topScorer = await db.one(
    `SELECT batter, SUM(runs)::int AS runs, COUNT(*)::int AS balls
       FROM balls WHERE match_id = $1 AND innings = $2 AND cycle = $3
      GROUP BY batter ORDER BY runs DESC LIMIT 1`,
    [matchId, innings, cycle]
  );

  const topBowler = await db.one(
    `SELECT bowler, COUNT(*)::int AS wickets
       FROM balls
      WHERE match_id = $1 AND innings = $2 AND cycle = $3
        AND is_wicket AND COALESCE(wicket_type, '') <> 'run out'
      GROUP BY bowler ORDER BY wickets DESC LIMIT 1`,
    [matchId, innings, cycle]
  );

  const boundaries = await db.one(
    `SELECT
       COUNT(*) FILTER (WHERE runs = 4)::int AS fours,
       COUNT(*) FILTER (WHERE runs = 6)::int AS sixes
     FROM balls WHERE match_id = $1 AND innings = $2 AND cycle = $3`,
    [matchId, innings, cycle]
  );

  const recent = await db.query(
    'SELECT over_no, ball_no, batter, bowler, runs, extras, is_wicket, commentary FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 6',
    [matchId]
  );

  const leader = await db.one(
    `SELECT u.name, SUM(p.points)::int AS points
       FROM predictions p JOIN users u ON u.id = p.user_id
      WHERE p.match_id = $1 AND p.points IS NOT NULL
      GROUP BY u.name ORDER BY points DESC LIMIT 1`,
    [matchId]
  );

  const ballsRemaining = Math.max(0, BALLS_PER_INNINGS - legalBalls);
  const runsNeeded = target ? Math.max(0, target - runs) : null;
  const requiredRate = runsNeeded !== null && ballsRemaining > 0
    ? Number(((runsNeeded / ballsRemaining) * 6).toFixed(2))
    : null;
  const runRate = legalBalls > 0 ? Number(((runs / legalBalls) * 6).toFixed(2)) : 0;

  const lines = [];
  lines.push(`Match: ${match.name} (id "${match.id}"), match loop number ${match.cycle}.`);
  lines.push(`Innings ${innings} in progress. Score ${runs}/${wickets} after ${last ? last.overs_text : '0.0'} overs. Current run rate ${runRate} runs per over.`);
  if (target) {
    lines.push(`First innings total ${target - 1}. Target ${target}. Runs needed ${runsNeeded}. Balls remaining ${ballsRemaining}. Required run rate ${requiredRate} runs per over.`);
  }
  if (topScorer && topScorer.runs !== null) {
    lines.push(`Top scorer this innings: ${topScorer.batter} with ${topScorer.runs} runs off ${topScorer.balls} balls.`);
  }
  if (topBowler && topBowler.wickets) {
    lines.push(`Most wickets this innings: ${topBowler.bowler} with ${topBowler.wickets}.`);
  }
  if (boundaries) {
    lines.push(`Boundaries this innings: ${boundaries.fours} fours and ${boundaries.sixes} sixes.`);
  }
  if (recent.rows.length) {
    const lastBalls = recent.rows
      .map((b) => `${b.over_no}.${b.ball_no} ${b.bowler} to ${b.batter}: ${b.is_wicket ? 'wicket' : `${b.runs + b.extras} run(s)`}`)
      .join('; ');
    lines.push(`Most recent deliveries, newest first: ${lastBalls}.`);
  }
  if (leader && leader.points !== null) {
    lines.push(`Prediction leaderboard leader: ${leader.name} with ${leader.points} points.`);
  }

  return {
    matchId,
    factsText: lines.join('\n'),
    summary: {
      innings,
      runs,
      wickets,
      overs: last ? last.overs_text : '0.0',
      runRate,
      target,
      runsNeeded,
      ballsRemaining,
      requiredRate,
      topScorer: topScorer || null,
      topBowler: topBowler || null,
      fours: boundaries ? boundaries.fours : 0,
      sixes: boundaries ? boundaries.sixes : 0,
      leader: leader || null
    }
  };
}

module.exports = { buildFacts, oversToBalls, BALLS_PER_INNINGS };
