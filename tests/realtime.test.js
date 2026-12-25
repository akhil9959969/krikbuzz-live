'use strict';

// The realtime check the brief describes, as a test.
//
// It opens 50 websocket clients on the demo match at the same time and asks two
// questions: did every ball reach every client, and how far behind the ball's own
// timestamp did it arrive. Then it reconnects one client that pretends to have
// missed the last four balls, and checks it gets exactly those four, in order,
// before any live ball.
//
// It needs a running server, so it skips itself when there is none:
//   BASE_URL=https://your-app.onrender.com node --test tests/realtime.test.js

const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');

const BASE = (process.env.BASE_URL || 'http://localhost:3999').replace(/\/+$/, '');
const WS = BASE.replace(/^http/, 'ws');
const CLIENTS = Number(process.env.CLIENTS || 50);

async function serverIsUp() {
  try {
    const res = await fetch(BASE + '/api/health');
    return res.ok;
  } catch {
    return false;
  }
}

test('50 fans, one match, every ball to everyone within a second', async (t) => {
  if (!(await serverIsUp())) {
    t.skip(`no server at ${BASE}`);
    return;
  }

  // Start from the match's own sequence counter, not from the last row in the
  // stored list: the list can be shorter than the match (retention, a fresh
  // cycle), and a stale starting point would measure the replay backlog as if
  // it were live delivery.
  const stateNow = await (await fetch(BASE + '/api/matches/demo/state')).json();
  const startSeq = (stateNow.match && stateNow.match.seq) || 0;

  const perBall = new Map(); // seq -> { count, firstArrival, lastArrival }
  const lags = [];
  const commentaryTypes = new Set();
  let connected = 0;

  await new Promise((resolve) => {
    for (let i = 0; i < CLIENTS; i++) {
      const ws = new WebSocket(`${WS}/ws?matchId=demo&since=${startSeq}`);
      ws.on('open', () => { connected += 1; });
      ws.on('message', (raw) => {
        let message;
        try { message = JSON.parse(raw); } catch { return; }
        if (message.type !== 'ball') return;

        const arrived = Date.now();
        if (message.ts) lags.push(arrived - new Date(message.ts).getTime());
        // A regression guard: commentary must arrive as text, never as an
        // object. An object renders as "[object Object]" in the feed.
        commentaryTypes.add(typeof message.commentary);

        if (!perBall.has(message.seq)) {
          perBall.set(message.seq, { count: 0, firstArrival: arrived, lastArrival: arrived });
        }
        const record = perBall.get(message.seq);
        record.count += 1;
        if (arrived < record.firstArrival) record.firstArrival = arrived;
        if (arrived > record.lastArrival) record.lastArrival = arrived;
      });
    }
    setTimeout(resolve, 15000);
  });

  assert.deepEqual([...commentaryTypes], ['string'], 'every ball should carry commentary as a string, saw: ' + [...commentaryTypes].join(','));
  assert.equal(connected, CLIENTS, 'every client should connect');

  const seqs = [...perBall.keys()].sort((a, b) => a - b);
  assert.ok(seqs.length >= 2, `expected balls during the window, got ${seqs.length}`);

  for (const seq of seqs) {
    assert.equal(perBall.get(seq).count, CLIENTS, `ball ${seq} should reach all ${CLIENTS} clients`);
  }

  for (let i = 1; i < seqs.length; i++) {
    assert.equal(seqs[i], seqs[i - 1] + 1, `ball sequence should have no gaps, saw ${seqs[i - 1]} then ${seqs[i]}`);
  }

  lags.sort((a, b) => a - b);
  const worstLag = lags[lags.length - 1];
  const spreads = seqs.map((seq) => perBall.get(seq).lastArrival - perBall.get(seq).firstArrival).sort((a, b) => a - b);
  console.log('[realtime] RESULT ' + JSON.stringify({
    clients: CLIENTS,
    connected: connected,
    balls: seqs.length,
    deliveries: lags.length,
    everyBallToEveryClient: seqs.every((seq) => perBall.get(seq).count === CLIENTS),
    seqGaps: seqs.length > 1 ? seqs[seqs.length - 1] - seqs[0] + 1 - seqs.length : 0,
    lagMs: { p50: lags[Math.floor(lags.length * 0.5)], p95: lags[Math.floor(lags.length * 0.95)], max: worstLag },
    fanOutSpreadMs: { p50: spreads[Math.floor(spreads.length * 0.5)], max: spreads[spreads.length - 1] }
  }));
  assert.ok(worstLag < 1000, `worst lag ${worstLag}ms should be under the brief's 1000ms`);
});

test('a reconnecting fan gets the balls it missed, in order, before live ones', async (t) => {
  if (!(await serverIsUp())) {
    t.skip(`no server at ${BASE}`);
    return;
  }

  const all = await (await fetch(BASE + '/api/matches/demo/balls?since=0')).json();
  assert.ok(all.balls.length > 4, 'need a few balls stored to test a replay');
  const last = all.balls[all.balls.length - 1].seq;
  const since = last - 4;

  const received = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(`${WS}/ws?matchId=demo&since=${since}`);
    ws.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (message.type === 'ball') received.push(message.seq);
    });
    setTimeout(() => { ws.close(); resolve(); }, 8000);
  });

  const firstFour = received.slice(0, 4);
  assert.deepEqual(firstFour, [since + 1, since + 2, since + 3, since + 4], 'the four missed balls should arrive first and in order');
  for (let i = 1; i < received.length; i++) {
    assert.ok(received[i] > received[i - 1], 'sequence numbers should only go up');
  }
  console.log('[realtime] REPLAY ' + JSON.stringify({
    since: since,
    firstFour: firstFour,
    contiguous: JSON.stringify(firstFour) === JSON.stringify([since + 1, since + 2, since + 3, since + 4]),
    ascending: received.every((v, i) => i === 0 || v > received[i - 1])
  }));
});
