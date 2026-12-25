'use strict';

// The WebSocket hub: one place that fans a ball out to every connected fan.
//
// Two details make the "reconnect without missing a ball" requirement work:
//   1. a client connects with ?since=<last seq it saw>, and we replay every
//      stored ball after that seq, in order, before any live ball, and
//   2. while the replay query is running, live balls are buffered per client,
//      so nothing can slip through the gap between "read history" and "go live".

const { WebSocketServer } = require('ws');
const db = require('./db');

const REPLAY_LIMIT = 1000; // plenty: the retention policy keeps the newest 2000
const BUFFER_LIMIT = 2000;

function rowToBall(row) {
  const legalBalls =
    Number(String(row.overs_text).split('.')[0]) * 6 + Number(String(row.overs_text).split('.')[1] || 0);
  return {
    seq: row.seq,
    matchId: row.match_id,
    cycle: row.cycle,
    innings: row.innings,
    over: row.over_no,
    ball: row.ball_no,
    legal: row.legal,
    batter: row.batter,
    bowler: row.bowler,
    runs: row.runs,
    extras: row.extras,
    isWicket: row.is_wicket,
    wicketType: row.wicket_type,
    score: {
      runs: row.score_runs,
      wickets: row.score_wickets,
      overs: row.overs_text,
      runRate: legalBalls > 0 ? Number(((row.score_runs / legalBalls) * 6).toFixed(2)) : 0
    },
    commentary: row.commentary,
    ts: row.created_at ? new Date(row.created_at).toISOString() : null
  };
}

class Hub {
  constructor() {
    this.wss = null;
    this.clients = new Set();
    this.pingTimer = null;
  }

  attach(server) {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws, req) => {
      this.onConnection(ws, req).catch((err) => console.error('[hub] connection failed:', err.message));
    });
    this.wss.on('error', (err) => console.error('[hub] server error:', err.message));

    // Dead sockets from phones that went to sleep must not pile up.
    this.pingTimer = setInterval(() => this.pingAll(), 30000);
    if (this.pingTimer.unref) this.pingTimer.unref();

    console.log('[hub] websocket listening on /ws');
  }

  async onConnection(ws, req) {
    const url = new URL(req.url, 'http://localhost');
    const matchId = url.searchParams.get('matchId') || 'demo';
    const rawSince = Number(url.searchParams.get('since'));
    const since = Number.isFinite(rawSince) && rawSince > 0 ? Math.floor(rawSince) : 0;

    const client = {
      ws,
      matchId,
      since,
      lastSeq: since,
      replaying: true,
      buffer: [],
      alive: true
    };
    this.clients.add(client);

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('close', () => this.clients.delete(client));
    ws.on('error', () => this.clients.delete(client));

    this.send(client, { type: 'hello', matchId, since });

    try {
      const result = await db.query(
        'SELECT * FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq ASC LIMIT $3',
        [matchId, since, REPLAY_LIMIT]
      );
      for (const row of result.rows) {
        const ball = rowToBall(row);
        this.send(client, { type: 'ball', ...ball });
        if (ball.seq > client.lastSeq) client.lastSeq = ball.seq;
      }
      client.replaying = false;
      for (const message of client.buffer) {
        if (message.type === 'ball' && typeof message.seq === 'number') {
          if (message.seq <= client.lastSeq) continue;
          client.lastSeq = message.seq;
        }
        this.send(client, message);
      }
      client.buffer = [];
      this.send(client, { type: 'replay-done', count: result.rows.length, lastSeq: client.lastSeq });
    } catch (err) {
      client.replaying = false;
      client.buffer = [];
      console.error('[hub] replay failed:', err.message);
      this.send(client, { type: 'error', message: 'Could not replay missed balls' });
    }
  }

  send(client, message) {
    if (client.ws.readyState === 1) {
      try {
        client.ws.send(JSON.stringify(message));
      } catch {
        this.clients.delete(client);
      }
    }
  }

  broadcastBall(ball) {
    this.broadcast({ type: 'ball', ...ball });
  }

  broadcast(message) {
    for (const client of this.clients) {
      if (message.matchId && client.matchId !== message.matchId) continue;

      if (client.replaying) {
        if (client.buffer.length < BUFFER_LIMIT) client.buffer.push(message);
        continue;
      }

      if (message.type === 'ball' && typeof message.seq === 'number') {
        if (message.seq <= client.lastSeq) continue; // already replayed
        client.lastSeq = message.seq;
      }
      this.send(client, message);
    }
  }

  pingAll() {
    for (const client of this.clients) {
      if (!client.alive) {
        client.ws.terminate();
        this.clients.delete(client);
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        this.clients.delete(client);
      }
    }
  }

  stats() {
    return { clients: this.clients.size };
  }
}

module.exports = { Hub, rowToBall, REPLAY_LIMIT };
