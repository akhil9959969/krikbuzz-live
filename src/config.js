'use strict';

// All configuration lives here and comes from environment variables.
// Nothing secret is ever written into the code, so the repo can be public.

require('dotenv').config();

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const config = {
  port: num(process.env.PORT, 3000),

  // Postgres. Either give the whole connection string (DATABASE_URL) or the
  // parts (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME). The parts exist so
  // the password can live in its own environment variable and never has to be
  // pasted inside a URL, where a symbol like @ or # would break the string.
  databaseUrl: process.env.DATABASE_URL || '',
  databaseSsl: process.env.DATABASE_SSL !== 'false',
  dbHost: process.env.DB_HOST || '',
  dbPort: num(process.env.DB_PORT, 5432),
  dbUser: process.env.DB_USER || '',
  dbPassword: process.env.DB_PASSWORD || '',
  dbName: process.env.DB_NAME || 'postgres',

  // Secret used to sign login tokens (HMAC-SHA256).
  authSecret: process.env.AUTH_SECRET || 'dev-only-secret-change-me',
  tokenTtlSeconds: num(process.env.TOKEN_TTL_SECONDS, 60 * 60 * 24 * 7),

  // Admin account seeded on first start.
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@krikbuzz.dev').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  adminName: process.env.ADMIN_NAME || 'Match Admin',

  // Groq (free tier). Empty key = fallbacks only, everything still works.
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqBaseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
  // qwen3.8-27b answers with content directly. The gpt-oss models are
  // reasoning models: they spend the whole token budget on reasoning and
  // return an empty content string, which is why every line used to fall
  // back to the template.
  groqModel: process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
  groqModelCommentary: process.env.GROQ_MODEL_COMMENTARY || process.env.GROQ_MODEL || 'qwen/qwen3.8-27b',
  llmDailyBudget: num(process.env.LLM_DAILY_BUDGET, 800),
  llmTimeoutMs: num(process.env.LLM_TIMEOUT_MS, 9000),

  // Simulator.
  ballIntervalMs: num(process.env.BALL_INTERVAL_MS, 3000),
  simSeed: num(process.env.SIM_SEED, 20261226),
  demoMatchId: 'demo',

  // Keep-alive ping (free hosts sleep without traffic).
  publicUrl: (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, ''),
  keepAliveMinutes: num(process.env.KEEP_ALIVE_MINUTES, 10),

  // Storage retention so a 24/7 demo cannot grow past a free database.
  retentionBalls: num(process.env.RETENTION_BALLS, 2000),
  retentionChat: num(process.env.RETENTION_CHAT, 500),

  // Chat rate limit from the brief: 5 messages per 10 seconds.
  chatLimitCount: num(process.env.CHAT_LIMIT_COUNT, 5),
  chatLimitWindowMs: num(process.env.CHAT_LIMIT_WINDOW_MS, 10000),

  // Ask-the-match rate limit, per user or per IP.
  askLimitCount: num(process.env.ASK_LIMIT_COUNT, 6),
  askLimitWindowMs: num(process.env.ASK_LIMIT_WINDOW_MS, 60000)
};

module.exports = config;
