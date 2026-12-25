'use strict';

// The only place that talks to Postgres.
// Everything else calls query() / one() so the SQL lives in one or two files.

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config');

const usingUrl = Boolean(config.databaseUrl);
const usingParts = Boolean(config.dbHost && config.dbUser);

if (!usingUrl && !usingParts) {
  console.error('[db] no database configured: set DATABASE_URL, or DB_HOST/DB_USER/DB_PASSWORD.');
}

const poolConfig = usingUrl
  ? { connectionString: config.databaseUrl }
  : {
      host: config.dbHost,
      port: config.dbPort,
      user: config.dbUser,
      password: config.dbPassword,
      database: config.dbName
    };

const pool = new Pool({
  ...poolConfig,
  // Supabase needs SSL. Local Postgres usually does not: set DATABASE_SSL=false.
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : false,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

// A pooled connection can drop (host restarts, network blip). Log it instead of
// letting it become an unhandled error that kills the process.
pool.on('error', (err) => {
  console.error('[db] idle client error:', err.message);
});

async function query(text, params) {
  return pool.query(text, params);
}

async function one(text, params) {
  const result = await pool.query(text, params);
  return result.rows[0] || null;
}

// Runs schema.sql. Safe to call on every start because every statement is
// CREATE TABLE IF NOT EXISTS.
async function init() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
}

// A short retry loop so a slow database or a cold start does not crash the app.
async function initWithRetry(attempts = 5, delayMs = 5000) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await init();
      return;
    } catch (err) {
      console.error(`[db] schema init failed (attempt ${attempt}/${attempts}):`, err.message);
      if (attempt === attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

module.exports = { pool, query, one, init, initWithRetry };
