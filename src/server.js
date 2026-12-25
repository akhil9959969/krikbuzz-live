'use strict';

// The entry point: builds the web server, attaches the WebSocket hub, starts
// the simulator and the keep-alive ping.
//
// It is deliberately one process. That is the simplest thing that can hold a
// WebSocket open 24/7 on a free host, and it is easy to explain out loud.

const http = require('http');
const path = require('path');
const express = require('express');

const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const llm = require('./llm');
const { Hub } = require('./hub');
const { Simulator } = require('./simulator');
const { createRouter } = require('./routes');
const { startKeepAlive } = require('./keepalive');

async function main() {
  await db.initWithRetry();
  await auth.seedAdmin();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  const hub = new Hub();
  const simulator = new Simulator({ hub, llm });

  app.use('/api', createRouter({ hub, simulator }));

  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir, { maxAge: '1h', index: 'index.html' }));
  app.get('/', (req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  const server = http.createServer(app);
  hub.attach(server);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, () => resolve());
  });
  console.log(`[server] listening on port ${config.port}`);

  await simulator.start();
  startKeepAlive();

  const shutdown = async (signal) => {
    console.log(`[server] ${signal} received, shutting down`);
    simulator.stop();
    server.close();
    try {
      await db.pool.end();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// The live link has to stay up until 31 Jan, so a single bad request or a
// dropped promise must be logged and survived, not turned into a crash loop.
process.on('uncaughtException', (err) => {
  console.error('[server] uncaught exception:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandled rejection:', reason);
});

main().catch((err) => {
  console.error('[server] failed to start:', err && err.stack ? err.stack : err);
  process.exit(1);
});
