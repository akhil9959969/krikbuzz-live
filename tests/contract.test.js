'use strict';

// Contract tests: they call a running server exactly the way the brief's tests
// would, so they prove the endpoint paths, status codes and payload shapes.
//
//   BASE_URL=https://your-app.onrender.com npm run test:contract
//
// If no server answers, the test skips instead of failing.

const test = require('node:test');
const assert = require('node:assert/strict');

const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@krikbuzz.dev';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

async function call(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;

  const response = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data };
}

test('the API matches the contract in the brief', async (t) => {
  const health = await call('/api/health').catch(() => null);
  if (!health || health.status !== 200) {
    t.skip(`no server at ${BASE}`);
    return;
  }

  assert.deepEqual(health.data, { status: 'ok' });

  const email = `fan-${Date.now()}@example.com`;
  let fanToken = '';
  let nextOver = null;

  await t.test('signup returns a token and a fan user', async () => {
    const res = await call('/api/auth/signup', {
      method: 'POST',
      body: { email, password: 'test-password-123', name: 'Contract Fan' }
    });
    assert.equal(res.status, 201);
    assert.ok(res.data.token);
    assert.equal(res.data.user.role, 'fan');
    fanToken = res.data.token;
  });

  await t.test('a duplicate email is refused', async () => {
    const res = await call('/api/auth/signup', {
      method: 'POST',
      body: { email, password: 'test-password-123', name: 'Contract Fan' }
    });
    assert.equal(res.status, 409);
  });

  await t.test('login returns a token', async () => {
    const res = await call('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'test-password-123' }
    });
    assert.equal(res.status, 200);
    assert.ok(res.data.token);
  });

  await t.test('a wrong password is refused', async () => {
    const res = await call('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'not-the-password' }
    });
    assert.equal(res.status, 401);
  });

  await t.test('matches lists the demo match', async () => {
    const res = await call('/api/matches');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data.matches));
    assert.ok(res.data.matches.some((m) => m.id === 'demo'));
  });

  await t.test('balls are returned in order after a sequence number', async () => {
    const res = await call('/api/matches/demo/balls?since=0&limit=20');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data.balls));
    let previous = 0;
    for (const ball of res.data.balls) {
      assert.ok(ball.seq > previous, 'seq must increase');
      previous = ball.seq;
      assert.ok(ball.score && typeof ball.score.overs === 'string');
      assert.ok(typeof ball.commentary === 'string' && ball.commentary.length > 0);
    }

    if (res.data.balls.length > 2) {
      const since = res.data.balls[1].seq;
      const later = await call(`/api/matches/demo/balls?since=${since}`);
      assert.ok(later.data.balls.every((b) => b.seq > since));
    }
  });

  await t.test('the scoreboard is ball-correct', async () => {
    const res = await call('/api/matches/demo/balls?since=0&limit=200&order=desc');
    const newest = res.data.balls[0];
    assert.ok(newest);
    const state = await call('/api/matches/demo/state');
    assert.equal(state.data.simulator.score.runs, newest.score.runs);
    assert.equal(state.data.simulator.score.wickets, newest.score.wickets);
    nextOver = state.data.nextOver;
  });

  await t.test('a prediction is accepted for the next over and refused twice', async () => {
    assert.ok(nextOver, 'the simulator must be running');
    const body = { innings: nextOver.innings, over: nextOver.over, bucket: '6-10' };
    const first = await call('/api/matches/demo/predictions', { method: 'POST', body, token: fanToken });
    assert.equal(first.status, 201);

    const second = await call('/api/matches/demo/predictions', { method: 'POST', body, token: fanToken });
    assert.equal(second.status, 409);
  });

  await t.test('a prediction for an over that already started is locked', async () => {
    const locked = { innings: 1, over: 1, bucket: '0-5' };
    const res = await call('/api/matches/demo/predictions', { method: 'POST', body: locked, token: fanToken });
    assert.equal(res.status, 409);
  });

  await t.test('predictions need a login', async () => {
    const res = await call('/api/matches/demo/predictions', {
      method: 'POST',
      body: { innings: 1, over: 2, bucket: '0-5' }
    });
    assert.equal(res.status, 401);
  });

  await t.test('the leaderboard responds', async () => {
    const res = await call('/api/matches/demo/leaderboard');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.data.leaderboard));
  });

  await t.test('chat posts a message', async () => {
    const res = await call('/api/matches/demo/chat', {
      method: 'POST',
      body: { text: 'Great over, Krikbuzz XI' },
      token: fanToken
    });
    assert.equal(res.status, 201);
    assert.ok(res.data.message && res.data.message.text);
  });

  await t.test('abusive chat is blocked with 422', async () => {
    const res = await call('/api/matches/demo/chat', {
      method: 'POST',
      body: { text: 'you are a fucking idiot' },
      token: fanToken
    });
    assert.equal(res.status, 422);
  });

  await t.test('chat is rate limited to 5 per 10 seconds', async () => {
    let sawTooMany = false;
    for (let i = 0; i < 8; i++) {
      const res = await call('/api/matches/demo/chat', {
        method: 'POST',
        body: { text: `over ${i} was steady` },
        token: fanToken
      });
      if (res.status === 429) {
        sawTooMany = true;
        break;
      }
    }
    assert.equal(sawTooMany, true, 'the 6th message inside 10 seconds must be refused');
  });

  await t.test('ask returns an answer string', async () => {
    const res = await call('/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'What is the score?' }
    });
    assert.equal(res.status, 200);
    assert.equal(typeof res.data.answer, 'string');
    assert.ok(res.data.answer.length > 0);
  });

  await t.test('simulate is admin only', async () => {
    const asFan = await call('/api/matches/demo/simulate', { method: 'POST', token: fanToken });
    assert.equal(asFan.status, 403);

    const anonymous = await call('/api/matches/demo/simulate', { method: 'POST' });
    assert.equal(anonymous.status, 401);

    if (ADMIN_PASSWORD) {
      const login = await call('/api/auth/login', {
        method: 'POST',
        body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }
      });
      assert.equal(login.status, 200);
      const asAdmin = await call('/api/matches/demo/simulate', { method: 'POST', token: login.data.token });
      assert.equal(asAdmin.status, 200);
    }
  });

  await t.test('an unknown route returns 404 JSON', async () => {
    const res = await call('/api/nope');
    assert.equal(res.status, 404);
    assert.ok(res.data.error);
  });
});
