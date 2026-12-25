'use strict';

// Unit tests for the simulator and the prediction scoring rule.
// Run with: npm test

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildMatchPlan,
  buildInnings,
  bucketFor,
  pointsFor,
  templateCommentary,
  oversText,
  BATTERS
} = require('../src/simulator');

test('the same seed always builds the same match', () => {
  const a = buildMatchPlan(1234);
  const b = buildMatchPlan(1234);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('a different seed builds a different match', () => {
  const a = buildMatchPlan(1);
  const b = buildMatchPlan(2);
  assert.notEqual(JSON.stringify(a.all), JSON.stringify(b.all));
});

test('an innings never exceeds 20 overs or 10 wickets', () => {
  const plan = buildMatchPlan();
  for (const innings of plan.innings) {
    assert.ok(innings.legalBalls <= 120, 'legal balls must be 120 or fewer');
    assert.ok(innings.wickets <= 10, 'wickets must be 10 or fewer');
    assert.ok(innings.deliveries.length > 0, 'an innings must have deliveries');
  }
});

test('the score only ever goes up inside an innings', () => {
  const plan = buildMatchPlan();
  for (const innings of plan.innings) {
    let last = -1;
    for (const delivery of innings.deliveries) {
      assert.ok(delivery.scoreRuns >= last, 'score must never go down inside an innings');
      last = delivery.scoreRuns;
    }
  }
});

test('every delivery names a batter from the squad and a bowler', () => {
  const plan = buildMatchPlan();
  for (const delivery of plan.all) {
    assert.ok(BATTERS.includes(delivery.batter), `unknown batter ${delivery.batter}`);
    assert.ok(delivery.bowler && delivery.bowler.length > 2);
    assert.ok(delivery.oversText.includes('.'));
  }
});

test('overs are written the cricket way, with legal balls only', () => {
  assert.equal(oversText(0), '0.0');
  assert.equal(oversText(5), '0.5');
  assert.equal(oversText(6), '1.0');
  assert.equal(oversText(37), '6.1');

  const plan = buildMatchPlan();
  const illegal = plan.all.filter((d) => !d.legal);
  for (const delivery of illegal) {
    // a wide or no ball adds a run but must not advance the over count
    assert.ok(delivery.extras > 0);
  }
});

test('the second innings chases one more than the first innings total', () => {
  const plan = buildMatchPlan();
  assert.equal(plan.target, plan.innings[0].total + 1);
});

test('run buckets follow the brief', () => {
  assert.equal(bucketFor(0), '0-5');
  assert.equal(bucketFor(5), '0-5');
  assert.equal(bucketFor(6), '6-10');
  assert.equal(bucketFor(10), '6-10');
  assert.equal(bucketFor(11), '11+');
  assert.equal(bucketFor(24), '11+');
});

test('prediction scoring is 10 exact, 3 next door, 0 otherwise', () => {
  assert.equal(pointsFor('6-10', '6-10'), 10);
  assert.equal(pointsFor('0-5', '6-10'), 3);
  assert.equal(pointsFor('11+', '6-10'), 3);
  assert.equal(pointsFor('0-5', '11+'), 0);
  assert.equal(pointsFor('11+', '0-5'), 0);
  assert.equal(pointsFor('6-10', '0-5'), 3);
});

test('the fallback commentary is always a sentence about the ball', () => {
  const plan = buildMatchPlan();
  const line = templateCommentary(plan.all[0]);
  assert.ok(line.includes(plan.all[0].bowler));
  assert.ok(line.length > 20);
});

test('an innings can be built on its own for a chase', () => {
  const innings = buildInnings({ seed: 7, innings: 2, target: 40 });
  assert.equal(innings.innings, 2);
  assert.ok(innings.total >= 40 || innings.wickets === 10 || innings.legalBalls === 120);
});
