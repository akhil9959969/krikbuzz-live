'use strict';

// Everything that talks to the language model.
//
// Three rules hold this file together:
//   1. NOTHING here is allowed to throw into a request. If the model is down,
//      rate limited or the daily budget is spent, these functions return null
//      and the caller uses a deterministic fallback. A mandatory feature must
//      never break because a free API said no.
//   2. Model output is cached in Postgres, so the same over of the same looping
//      demo match is only ever generated once.
//   3. Ask-the-Match answers are checked against the fact sheet: any number in
//      the answer that is not in the facts is treated as invented and refused.

const config = require('./config');
const db = require('./db');

// Per-feature daily caps. Together they stay under config.llmDailyBudget, which
// stays under Groq's free-tier requests-per-day allowance.
// Calls allowed per feature per day on the free tier. Commentary is one call
// per over (six lines), so a match cycle costs 20; the cap has to cover several
// cycles or the feed quietly falls back to template lines.
const FEATURE_CAPS = { commentary: 200, ask: 120, moderation: 300, summary: 20 };

const counters = { day: '', used: {} };

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function resetIfNewDay() {
  const today = todayKey();
  if (counters.day !== today) {
    counters.day = today;
    counters.used = {};
  }
}

async function reserveBudget(feature) {
  resetIfNewDay();
  const total = Object.values(counters.used).reduce((a, b) => a + b, 0);
  if (total >= config.llmDailyBudget) return false;
  const cap = FEATURE_CAPS[feature] || 10;
  if ((counters.used[feature] || 0) >= cap) return false;
  counters.used[feature] = (counters.used[feature] || 0) + 1;

  // Also recorded in the database so the day's usage is visible in one query.
  db.query(
    'INSERT INTO llm_budget (day, calls) VALUES ($1, 1) ON CONFLICT (day) DO UPDATE SET calls = llm_budget.calls + 1',
    [todayKey()]
  ).catch(() => {});

  return true;
}

async function callModel(messages, { model, maxTokens = 200, temperature = 0.6, feature = 'general' } = {}) {
  if (!config.groqApiKey) return null;
  if (!(await reserveBudget(feature))) return null;

  try {
    const response = await fetch(`${config.groqBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.groqApiKey}`
      },
      body: JSON.stringify({
        model: model || config.groqModel,
        messages,
        max_tokens: maxTokens,
        temperature
      }),
      signal: AbortSignal.timeout(config.llmTimeoutMs)
    });

    if (!response.ok) {
      console.warn('[llm] HTTP', response.status);
      return null;
    }
    const data = await response.json();
    const content =
      data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : null;
    return content ? String(content).trim() : null;
  } catch (err) {
    console.warn('[llm] request failed:', err.message);
    return null;
  }
}

async function getCached(key) {
  try {
    const row = await db.one('SELECT value FROM llm_cache WHERE key = $1', [key]);
    return row ? row.value : null;
  } catch {
    return null;
  }
}

async function setCached(key, value) {
  try {
    await db.query(
      `INSERT INTO llm_cache (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, created_at = now()`,
      [key, value]
    );
  } catch {
    // cache is an optimisation, never a requirement
  }
}

function describeBall(d) {
  if (d.isWicket) return `WICKET (${d.wicketType}), ${d.runs + d.extras} run(s)`;
  if (d.extras) return `${d.extraType || 'extra'}, 1 extra run`;
  return `${d.runs} run(s)`;
}

// One line of commentary per delivery, generated one call per over.
// The demo match loops, so this is cached by innings and over and reused.
async function commentaryLines(deliveries, context = {}) {
  if (!deliveries || !deliveries.length) return null;
  const key = `commentary:${deliveries[0].innings}:${deliveries[0].over}`;

  const cached = await getCached(key);
  if (cached) {
    try {
      const lines = JSON.parse(cached);
      if (Array.isArray(lines) && lines.length >= deliveries.length) return lines;
    } catch {
      // fall through and regenerate
    }
  }

  const facts = deliveries
    .map(
      (d, i) =>
        `${i + 1}. over ${d.over}, delivery ${i + 1}: ${d.bowler} to ${d.batter}, ${describeBall(d)}; score ${d.scoreRuns}/${d.scoreWickets} after ${d.oversText}`
    )
    .join('\n');

  const prompt = `You are a cricket commentator writing for a live text feed.
For each delivery below, write exactly ONE short line of commentary, at most 18 words.
Use only the facts given. Do not invent player names, numbers or events.
No numbering, no quotes, plain text only.
Return exactly ${deliveries.length} lines, one per delivery, in the same order, and nothing else.

${context.teams ? `Teams: ${context.teams.home} batting against ${context.teams.away}.` : ''}
DELIVERIES
${facts}`;

  const text = await callModel(
    [
      { role: 'system', content: 'You write short, factual cricket commentary lines.' },
      { role: 'user', content: prompt }
    ],
    { model: config.groqModelCommentary, maxTokens: 400, temperature: 0.7, feature: 'commentary' }
  );

  if (!text) return null;

  const lines = text
    .split('\n')
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*])\s+/, '').trim())
    .filter(Boolean);

  if (!lines.length) return null;

  // Keep whatever the model gave us. A missing or unusable line falls back to
  // the template for that ball alone, instead of throwing away the whole over.
  const chosen = [];
  for (let i = 0; i < deliveries.length; i++) {
    const line = lines[i];
    chosen.push(typeof line === 'string' && line.trim() ? line.trim() : null);
  }
  if (!chosen.some(Boolean)) return null;

  // Only a complete over is worth caching; a partial one is retried next cycle.
  if (chosen.every(Boolean)) await setCached(key, JSON.stringify(chosen));
  return chosen;
}

// True when every number in the answer also appears in the facts.
function isGrounded(answer, facts) {
  const factNumbers = new Set((facts.match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n))));
  const answerNumbers = (answer.match(/\d+(?:\.\d+)?/g) || []).map((n) => String(Number(n)));
  return answerNumbers.every((n) => factNumbers.has(n));
}

// Returns { answer } when the model gave a grounded answer, or { answer: null }
// when it refused or produced something that failed the number check.
async function askTheMatch(question, facts) {
  const text = await callModel(
    [
      {
        role: 'system',
        content:
          'You are "Ask the Match" inside a live cricket app. Answer ONLY from the FACTS block. ' +
          'Never invent a number, a name or an event. If the facts do not contain the answer, reply exactly NOT_IN_DATA. ' +
          'Answer in at most two sentences.'
      },
      { role: 'user', content: `FACTS:\n${facts}\n\nQUESTION: ${question}\n\nAnswer:` }
    ],
    { maxTokens: 160, temperature: 0.2, feature: 'ask' }
  );

  if (!text) return { answer: null, reason: 'model-unavailable' };
  if (/NOT_IN_DATA/i.test(text)) return { answer: null, reason: 'not-in-data' };
  if (!isGrounded(text, facts)) return { answer: null, reason: 'ungrounded-number' };
  return { answer: text };
}

async function inningsSummary(data) {
  const key = `summary:${data.innings}:${data.total}:${data.wickets}`;
  const cached = await getCached(key);
  if (cached) return cached;

  const text = await callModel(
    [
      {
        role: 'system',
        content:
          'You write very short cricket innings summaries. Use only the facts given. Never invent names or numbers.'
      },
      {
        role: 'user',
        content:
          `Innings ${data.innings} has ended.\n` +
          `Facts: ${data.overs} overs, ${data.total}/${data.wickets}. Target for the chase: ${data.target}. ` +
          `Teams: ${data.teams.home} and ${data.teams.away}.\n` +
          'Write exactly 3 highlight lines, each at most 18 words, one per line, no numbering.'
      }
    ],
    { maxTokens: 160, temperature: 0.6, feature: 'summary' }
  );

  const fallback =
    `Innings ${data.innings} ended at ${data.total}/${data.wickets} after ${data.overs} overs.\n` +
    `${data.innings === 1 ? `The chase needs ${data.target} to win.` : 'That is the end of the match.'}\n` +
    `The demo match will loop and start again automatically.`;

  const value = text || fallback;
  await setCached(key, value);
  return value;
}

// --- chat moderation -------------------------------------------------------

const BANNED_WORDS = [
  'fuck', 'fucking', 'fucker', 'motherfucker', 'shit', 'bullshit', 'bitch', 'bastard',
  'asshole', 'dickhead', 'cunt', 'whore', 'slut', 'retard', 'retarded',
  'faggot', 'nigger', 'nigga', 'chink', 'paki', 'kike', 'spic',
  'rape', 'rapist', 'kys',
  // Everyday insults, so the fallback still blocks the obvious ones when the
  // model is unavailable. Plural forms are listed because the word check
  // matches whole words only.
  'idiot', 'idiots', 'idiotic', 'moron', 'morons', 'moronic', 'stupid',
  'dumbass', 'loser', 'losers', 'scumbag', 'imbecile'
];

const BANNED_PHRASES = [
  /kill\s+(yourself|urself|him|her|them)/i,
  /go\s+die/i,
  /i\s+will\s+(find|hurt|kill)\s+you/i
];

function ruleCheck(text) {
  const lower = String(text).toLowerCase();

  for (const phrase of BANNED_PHRASES) {
    if (phrase.test(text)) return { blocked: true, reason: 'abusive language' };
  }
  for (const word of BANNED_WORDS) {
    if (new RegExp(`(^|[^a-z])${word}([^a-z]|$)`, 'i').test(lower)) {
      return { blocked: true, reason: 'abusive language' };
    }
  }
  if (/(https?:\/\/|www\.)/i.test(text)) {
    return { blocked: true, reason: 'links are not allowed in chat' };
  }
  if (/(.)\1{11,}/.test(text)) {
    return { blocked: true, reason: 'repeated characters look like spam' };
  }
  return { blocked: false, reason: null };
}

// Local rules first (free and instant), then the model for anything subtler.
async function moderate(text) {
  const rule = ruleCheck(text);
  if (rule.blocked) return { blocked: true, reason: rule.reason, source: 'rules' };

  const verdict = await callModel(
    [
      {
        role: 'system',
        content:
          'You are a chat moderator for a family-friendly cricket app. ' +
          'Reply with exactly one word: ALLOW or BLOCK.'
      },
      {
        role: 'user',
        content: `Message: """${text}"""\nDoes this message contain abuse, harassment, hate speech, sexual content or spam? Reply ALLOW or BLOCK.`
      }
    ],
    { maxTokens: 4, temperature: 0, feature: 'moderation' }
  );

  if (!verdict) return { blocked: false, reason: null, source: 'rules-only' };
  if (/block/i.test(verdict)) {
    return { blocked: true, reason: 'AI moderation flagged this message', source: 'ai' };
  }
  return { blocked: false, reason: null, source: 'ai' };
}

module.exports = {
  commentaryLines,
  askTheMatch,
  inningsSummary,
  moderate,
  ruleCheck,
  isGrounded,
  describeBall,
  callModel,
  reserveBudget,
  BANNED_WORDS,
  BANNED_PHRASES,
  FEATURE_CAPS
};
