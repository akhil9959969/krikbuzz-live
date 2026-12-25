'use strict';

// Unit tests for the no-AI fallback of Ask the Match: the answers it can give
// from stored numbers, and the questions it must refuse.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';

const test = require('node:test');
const assert = require('node:assert/strict');

const { answerFromFacts } = require('../src/routes');

const facts = {
  innings: 2,
  runs: 88,
  wickets: 3,
  overs: '11.4',
  runRate: 7.54,
  target: 143,
  runsNeeded: 55,
  ballsRemaining: 50,
  requiredRate: 6.6,
  topScorer: { batter: 'A. Iyer', runs: 34, balls: 22 },
  topBowler: { bowler: 'B. Kumar', wickets: 2 },
  fours: 6,
  sixes: 2,
  leader: { name: 'Test Fan', points: 47 }
};

test('the top scorer question is answered from the facts', () => {
  const answer = answerFromFacts('Who is the top scorer?', facts);
  assert.ok(answer.includes('A. Iyer'));
  assert.ok(answer.includes('34'));
});

test('the score question is answered', () => {
  const answer = answerFromFacts('What is the score?', facts);
  assert.ok(answer.includes('88'));
  assert.ok(answer.includes('11.4'));
});

test('the target question is answered', () => {
  const answer = answerFromFacts('How many runs do they need?', facts);
  assert.ok(answer.includes('143'));
  assert.ok(answer.includes('55'));
});

test('the bowling question is answered', () => {
  const answer = answerFromFacts('Who has taken the most wickets?', facts);
  assert.ok(answer.includes('B. Kumar'));
});

test('off-topic questions are refused, not answered', () => {
  for (const question of [
    'What is the weather in Hyderabad tomorrow?',
    'Who won the football last night?',
    'What is the capital of France?',
    'Tell me a joke'
  ]) {
    assert.equal(answerFromFacts(question, facts), null, question);
  }
});

test('"tomorrow" is not mistaken for "rr" (run rate)', () => {
  assert.equal(answerFromFacts('Will it rain tomorrow?', facts), null);
  assert.ok(answerFromFacts('What is the rr?', facts).includes('7.54'));
});
