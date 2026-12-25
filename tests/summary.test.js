'use strict';

// The innings summary is only produced when an innings ends, which in real time
// is about six minutes of the demo. This test makes it happen on purpose:
// a unit test proves the three lines and the cache, and an integration test
// drives the match to the end of an innings and waits for the broadcast.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:5432/test';
process.env.GROQ_API_KEY = '';

const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');

const BASE = (process.env.BASE_URL || 'http://localhost:3999').replace(/\/+$/, '');
const WS = BASE.replace(/^http/, 'ws');

// --- unit: three lines, and the second call comes from the cache -----------

test('inningsSummary writes three lines and caches them', async () => {
  const db = require('../src/db');
  const cache = new Map();
  db.one = async (sql, params) => (cache.has(params[0]) ? { value: cache.get(params[0]) } : null);
  db.query = async (sql, params) => { cache.set(params[0], params[1]); return { rows: [], rowCount: 1 }; };

  const llm = require('../src/llm');
  const data = {
    innings: 1,
    total: 164,
    wickets: 7,
    overs: '20.0',
    target: 165,
    teams: { home: 'Krikbuzz XI', away: 'Challengers XI' }
  };

  const first = await llm.inningsSummary(data);
  const lines = String(first).split('\n').map((l) => l.trim()).filter(Boolean);
  assert.equal(lines.length, 3, 'the summary should be exactly three lines, got ' + JSON.stringify(lines));
  assert.ok(lines.every((l) => l.length > 0), 'no line should be empty');
  assert.ok(/164/.test(first) && /7/.test(first), 'the summary should carry the real score, got: ' + first);

  const key = 'summary:1:164:7';
  assert.ok(cache.has(key), 'the summary should be cached under ' + key);

  // Replace the cached value: if the second call returns it, the cache was read
  // rather than the summary being generated again.
  cache.set(key, 'SENTINEL FROM CACHE');
  const second = await llm.inningsSummary(data);
  assert.equal(second, 'SENTINEL FROM CACHE', 'the second call should come from the cache');
});

// --- integration: drive the match to the end of an innings -----------------

test('the demo match broadcasts a three-line summary when an innings ends', async (t) => {
  let up = false;
  for (let i = 0; i < 30; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch (e) {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!up) {
    t.skip('no server at ' + BASE);
    return;
  }

  const login = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@krikbuzz.dev', password: process.env.ADMIN_PASSWORD || 'Krikbuzz-demo-2026' })
  }).then((r) => r.json());

  const summaries = [];
  const ws = new WebSocket(WS + '/ws?matchId=demo&since=0');
  ws.on('message', (raw) => {
    const message = JSON.parse(raw);
    if (message.type === 'summary') summaries.push(message);
  });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });

  // Push the match forward a ball at a time until an innings ends.
  for (let i = 0; i < 400 && summaries.length === 0; i++) {
    const res = await fetch(BASE + '/api/matches/demo/simulate', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + login.token }
    });
    assert.equal(res.status, 200, 'simulate should answer 200, got ' + res.status);
    await new Promise((r) => setTimeout(r, 15));
  }

  ws.close();
  assert.ok(summaries.length >= 1, 'an innings should have ended within 400 deliveries');

  const lines = String(summaries[0].summary).split('\n').map((l) => l.trim()).filter(Boolean);
  assert.equal(lines.length, 3, 'the broadcast summary should be three lines, got ' + JSON.stringify(lines));
  console.log('[summary] innings ' + summaries[0].innings + ' -> ' + JSON.stringify(lines));
});
