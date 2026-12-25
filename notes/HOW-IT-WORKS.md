# How every file works, in plain English

Read this before the walkthrough. One section per file. Short sentences on purpose.

---

## `src/server.js` — the front door

This is where the program starts. It does five things in order:

1. Connects to the database and creates the tables if they are missing (`db.initWithRetry`).
2. Creates the admin account from the environment variables if it does not exist (`auth.seedAdmin`).
3. Builds the web app: the JSON API under `/api`, and the static files in `public/`.
4. Starts the HTTP server and attaches the WebSocket hub to it. They share one port.
5. Starts the ball simulator and the keep-alive ping.

At the bottom there are two handlers, `uncaughtException` and `unhandledRejection`. They log the error and keep the process alive. Reason: the live link has to stay up until 31 January, and a crash loop would take it down.

---

## `src/config.js` — settings in one place

Every setting comes from an environment variable, with a sensible default. Nothing secret is written in the code, so the repository can be public. If you want to know "where does the ball interval come from?", the answer is here: `BALL_INTERVAL_MS`, default 3000.

---

## `src/db.js` — the only file that talks to Postgres

It creates one connection pool and exposes two helpers, `query()` and `one()`. `one()` returns the first row or null. Every other file uses these, so all the SQL starts in one place.

`init()` reads `schema.sql` and runs it. Every statement in that file is `CREATE TABLE IF NOT EXISTS`, so running it on every start is safe.

---

## `src/schema.sql` — the tables

- `users` — id, email, password hash, name, role.
- `matches` — the demo match, its name, and `seq`, the last sequence number handed out.
- `balls` — one row per delivery, with `seq` and the score after that ball.
- `predictions` — one row per fan per over, with points and correct filled in when the over ends.
- `chat_messages` — every message, including blocked ones (stored with `blocked = true`).
- `sim_state` — how far the simulator has played, so a restart continues the match.
- `llm_cache` — model output that has already been generated, so it is never paid for twice.
- `llm_budget` — how many model calls were made today.

Two constraints matter in the walkthrough:
- `UNIQUE (match_id, seq)` on balls: a sequence number cannot repeat.
- `UNIQUE (match_id, cycle, user_id, innings, over_no)` on predictions: one prediction per fan per over, enforced by the database itself.

---

## `src/auth.js` — passwords and tokens

- `hashPassword` uses **scrypt** with a random salt. The stored value looks like `scrypt$salt$hash`.
- `verifyPassword` hashes what was typed with the same salt and compares with `timingSafeEqual`, so an attacker cannot learn the password from how long the comparison takes.
- `signToken` makes a token: the payload as base64 plus an HMAC-SHA256 signature made with `AUTH_SECRET`. If anyone edits the payload, the signature no longer matches and the token is rejected.
- `attachUser` runs on every request. If there is a Bearer token it verifies it and then **reads the user from the database**, so the role always comes from the database, not from the token.
- `requireAuth` returns 401 if there is no user. `requireAdmin` returns 403 if the role is not `admin`.

---

## `src/simulator.js` — the match, and the scoring rule

Two parts.

**The plan (pure functions).** `buildMatchPlan(seed)` builds both innings in memory: every delivery, who faced it, who bowled, runs, extras, wickets, and the score after each ball. It uses `mulberry32`, a small seeded random generator, so the same seed always gives the same match. No database, no clock, which is why the tests can check it exactly.

**The player (the `Simulator` class).** Every 3 seconds it takes the next delivery from the plan, asks the database for the next `seq`, inserts the ball, broadcasts it, and updates `sim_state`. When the plan runs out, `startNewCycle()` increments the cycle and starts again, so the match loops forever.

`pointsFor(predicted, actual)` is the prediction rule: 10 for the exact bucket, 3 for a neighbouring bucket, 0 otherwise. It lives in plain JavaScript so it can be tested without a database.

`prune()` deletes old balls and chat so a 24/7 demo never fills the free database.

---

## `src/hub.js` — the WebSocket hub and the replay

This is the file the walkthrough will ask about. Two ideas:

**Fan-out.** The hub keeps a `Set` of connected sockets. `broadcastBall(ball)` sends the ball to every socket. That is one write per fan, no polling.

**Replay without a gap.** When a socket connects with `?since=123`:
1. it is marked `replaying` and any live ball is pushed into its own buffer,
2. the hub reads every ball with `seq > 123` from the database, in order, and sends them,
3. the socket is marked live and the buffer is flushed, skipping anything the replay already sent.

Why the buffer: without it, a ball bowled between "read the history" and "go live" would be lost. That is the exact question in the brief ("how does a reconnecting fan get missed balls"), so answer it with the buffer.

The hub also pings every socket every 30 seconds and drops the ones that do not answer, so dead phone connections do not pile up.

---

## `src/routes.js` — every endpoint

One function per endpoint, in the order the brief lists them. Three details worth knowing:

- **Predictions are locked by the simulator, not by a timer.** `simulator.nextOver()` says which over is still predictable. If the request names any other over, it gets 409.
- **Chat rate limit** is a sliding window: keep the timestamps of the last messages, drop the ones older than 10 seconds, refuse if 5 remain.
- **Ask the Match** builds the facts, asks the model, and if the model refuses or fails the number check, falls back to a deterministic answer built from the same numbers.

---

## `src/facts.js` — what the AI is allowed to know

It reads the database and writes a short block of facts: score, overs, run rate, target, runs needed, balls left, required rate, top scorer, leading wicket taker, boundaries, the last six balls, and the prediction leader. The model only sees this block. Anything not in it is not in the answer.

---

## `src/llm.js` — the model, the cache, the budget, the guardrail

- `callModel` talks to Groq. It never throws: any error returns `null`, and the caller uses a fallback.
- `reserveBudget` counts calls per feature and per day. Over the cap, the model is skipped.
- `commentaryLines` generates one line per delivery for a whole over in a single call and caches it. The demo match repeats, so the cache is filled once and reused.
- `isGrounded` is the guardrail: it pulls every number out of the answer and checks it appears in the facts. If one does not, the answer is rejected as invented.
- `moderate` runs the local rules first, then asks the model for ALLOW or BLOCK.

---

## `public/index.html`, `styles.css`, `app.js` — the client

No framework and no build step. `index.html` is the layout: scoreboard, tabs, feed, predict, chat, ask, table. `styles.css` is mobile-first. `app.js` does three things:

1. Calls the API with `fetch`, keeping the token in `localStorage`.
2. Opens the WebSocket with `since = lastSeq`, and on every `ball` message updates the score and prepends to the feed. If the socket closes, it reconnects with backoff and the same `since`, so the server replays what it missed.
3. Handles the loading, empty and error states, and shows the 422 moderation message and the 429 rate-limit message as they are.

---

## `src/keepalive.js` — why the app pings itself

Free hosts sleep a service after 15 minutes without traffic. The demo match has to keep running until 31 January, so every 10 minutes the app calls its own `/api/health`. That is inbound traffic, so the service never sleeps. It is wrapped so a failed ping logs once and never crashes anything.

---

## `tests/` — the proof

- `simulator.test.js` — the plan is deterministic, an innings never exceeds 20 overs or 10 wickets, the score only goes up inside an innings, buckets and points follow the rule.
- `auth.test.js` — passwords verify, tokens round-trip, a token edited to say `admin` is rejected, an expired token is rejected.
- `llm.test.js` — the moderation rules block abuse and allow normal chat, and the number check rejects invented numbers.
- `contract.test.js` — calls a running server with the exact paths from the brief and checks the status codes: 201 signup, 409 duplicate, 401 wrong password, 409 locked prediction, 422 abusive chat, 429 rate limit, 403 simulate as a fan, 404 unknown route.
