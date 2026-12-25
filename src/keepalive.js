'use strict';

// Why this file exists, in one sentence: free hosting sleeps a service that
// gets no traffic for 15 minutes, and the demo match has to keep running until
// 31 Jan, so once every ten minutes the app calls its own public /api/health.
//
// It is deliberately quiet. A failed ping is logged once, never thrown, and can
// never crash the process.

const config = require('./config');

function startKeepAlive() {
  const base = config.publicUrl;

  if (!base) {
    console.log('[keepalive] no PUBLIC_URL or RENDER_EXTERNAL_URL set, so the ping is off');
    return null;
  }

  const url = `${base}/api/health`;
  const everyMs = Math.max(config.keepAliveMinutes, 1) * 60 * 1000;
  let warned = false;

  const ping = async () => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!response.ok && !warned) {
        warned = true;
        console.warn('[keepalive] health ping returned', response.status);
      }
      if (response.ok) warned = false;
    } catch (err) {
      if (!warned) {
        warned = true;
        console.warn('[keepalive] ping failed:', err.message);
      }
    }
  };

  const timer = setInterval(ping, everyMs);
  if (timer.unref) timer.unref();

  console.log(`[keepalive] pinging ${url} every ${config.keepAliveMinutes} minutes`);
  return timer;
}

module.exports = { startKeepAlive };
