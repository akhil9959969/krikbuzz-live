'use strict';

// Unit tests for the AI safety rails: the local moderation rules and the
// "no invented numbers" check. Neither test needs a model or a database.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ruleCheck, isGrounded } = require('../src/llm');

test('normal cricket chat is allowed', () => {
  for (const text of [
    'What a six!',
    'Krikbuzz XI are batting well tonight',
    'I predict 11+ this over',
    'That was a terrible review'
  ]) {
    assert.equal(ruleCheck(text).blocked, false, text);
  }
});

test('abuse is blocked by the local rules before any model call', () => {
  const verdict = ruleCheck('you are a fucking idiot');
  assert.equal(verdict.blocked, true);
  assert.ok(verdict.reason.length > 0);
});

test('threats are blocked', () => {
  assert.equal(ruleCheck('i will kill you').blocked, true);
  // Everyday insults are blocked by the rules alone, so moderation still works
  // when the model is unavailable or out of quota.
  assert.equal(ruleCheck('you are an idiot, shut up').blocked, true);
  assert.equal(ruleCheck('what a stupid decision').blocked, true);
  assert.equal(ruleCheck('just go die').blocked, true);
});

test('links and spam are blocked', () => {
  assert.equal(ruleCheck('free money at https://spam.example').blocked, true);
  assert.equal(ruleCheck('aaaaaaaaaaaaaaaaaaaaa').blocked, true);
});

test('the word "assist" is not caught by the word "ass" style rules', () => {
  assert.equal(ruleCheck('great assist by the fielder').blocked, false);
});

test('grounded answers pass and invented numbers fail', () => {
  const facts = 'Score 88/3 after 11.4 overs. Top scorer A. Iyer with 34 runs. Target 143.';
  assert.equal(isGrounded('A. Iyer has 34 runs.', facts), true);
  assert.equal(isGrounded('The score is 88/3 after 11.4 overs.', facts), true);
  assert.equal(isGrounded('A. Iyer has 57 runs.', facts), false);
  assert.equal(isGrounded('They need 55 runs from 50 balls.', facts), false);
});

test('an answer with no numbers is trivially grounded', () => {
  const facts = 'Score 88/3 after 11.4 overs.';
  assert.equal(isGrounded('The batting side is on top.', facts), true);
});
