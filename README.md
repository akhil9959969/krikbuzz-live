# Krikbuzz Live

A live cricket match centre with AI, built for **India AI Open, Round 2 — Full Stack Developer (Build)**.

- **Live link:** https://krikbuzz-live-o8gh.onrender.com
- **Repository:** https://github.com/akhil9959969/krikbuzz-live

A demo match with the id `demo` runs all the time. A ball is bowled every three seconds, forever. Fans watch the score and the ball-by-ball feed update live, predict the next over, chat with each other, and ask the match questions that are answered only from stored data.

---

## What it does

- **Live scoreboard** — runs, wickets, overs (legal balls only) and run rate, correct after every single delivery.
- **Ball-by-ball feed** — every delivery stored with an increasing sequence number, with one line of commentary.
- **Realtime** — a WebSocket hub pushes every ball to every connected fan in well under a second. A fan who loses network sends its last sequence number and receives every missed ball, in order, before live play resumes.
- **Predictions** — before each over, predict whether it will produce 0-5, 6-10 or 11+ runs. One prediction per fan per over, locked the moment the over starts, scored 10 for the exact bucket and 3 for the neighbouring one.
- **Leaderboard** — live prediction standings.
- **Fan chat** — realtime, rate limited to 5 messages per 10 seconds, and moderated: local rules first, then an AI classifier. Blocked messages return HTTP 422.
- **AI commentary** — one line per ball, generated from the ball data only, never blocking the feed.
- **Ask the Match** — "who is the top scorer?", "how many do they need?" answered from stored data. Any number in an answer that is not in the facts is treated as invented and refused.
- **Mobile-first UI** — loading, empty and error states, keyboard and screen-reader basics.

---

## Status against the brief

| Item | Status | Notes |
| --- | --- | --- |
| M1 Auth and roles | Done | Email + password, scrypt hashes, signed tokens. `fan` and `admin` roles enforced on the server, never in the browser. |
| M2 Live feed and scoreboard | Done | Every delivery stored with `seq`; score, wickets, overs (legal balls only) and run rate are ball-correct. |
| M3 Realtime + replay | Done | `/ws?matchId=&since=`; missed balls replayed in order, live balls buffered during replay so none are lost. |
| M4 Predictions | Done | Per-over buckets, locked when the over starts, one per fan per over (database unique constraint), 10/3 scoring, live leaderboard. |
| M5 Fan chat | Done | Realtime broadcast, 5 messages per 10 seconds, AI moderation returning 422. |
| M6 AI | Done | Per-ball commentary from ball data only (cached, with a template fallback), Ask the Match grounded in stored facts with a number check and a refusal path. |
| M7 Product quality | Done | Responsive layout, loading skeletons, empty states, error banner with retry, `aria-live` regions, tab keyboard navigation, skip link. |
| G1 Redis pub/sub across 2 instances | Not done | Deliberately out of scope: a second instance and a broker is the first thing to add at scale, and it is the answer to "what breaks at 100,000 fans" in ARCHITECTURE. A single free instance is enough for this deployment. |
| G2 AI innings summary | Done | Three highlight lines when an innings ends, broadcast to every fan, cached by innings and score so a looping match does not pay for the same summary twice. `tests/summary.test.js` proves both the three lines and the cache. |
| Bonus: PWA with an offline scorecard | Done | Installable (manifest and icon) plus a service worker that caches the page shell. With no network the app still opens and shows the last score it saw, clearly labelled as the last score, with that ball's commentary. The live API is never cached, because a stale score pretending to be live would be worse than an honest message. |
| Bonus: voice Ask the Match | Done | A Mic button beside Ask, using the browser's own speech recognition and speech synthesis, so no key, no account and no cost. The button does not appear in a browser without support, and a refused microphone hides it with a sentence saying so. |
| Bonus: wicket push notifications | Not done | Would need a push service account and a subscription flow; the two bonuses that could be finished and proved were prioritised instead. |

---

## Stack

- **Node.js 20+** with **Express** for the API and the static client.
- **ws** for the WebSocket hub.
- **Postgres** (Supabase free tier) through the **pg** driver.
- **Plain HTML, CSS and JavaScript** on the client. No framework and no build step: there is nothing between the source and the browser that has to be explained.
- **Groq** (free tier) for commentary, Ask the Match and moderation, with deterministic fallbacks so a rate limit never breaks a feature.

---

## Run it locally

You need Node 20 or newer and any Postgres database.

```bash
# 1. install dependencies
npm install

# 2. copy the example environment file and fill it in
cp .env.example .env

# 3. start it (creates its own tables on first run)
npm start

# 4. open http://localhost:3000
```

The app creates every table it needs on startup (`src/schema.sql`), so an empty database is fine.

### Environment variables

| Variable | Required | What it is |
| --- | --- | --- |
| `PORT` | no | Port to listen on. Render sets this automatically. |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | yes* | Postgres connection details. Supabase: Connect → Direct → **Session pooler** (that one is reachable over IPv4). |
| `DATABASE_URL` | no | Alternative to the five variables above, as one connection string. |
| `DATABASE_SSL` | no | `false` for a local Postgres without SSL. Defaults to on. |
| `AUTH_SECRET` | yes | Random string used to sign login tokens. Changing it logs everyone out. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | yes | The admin account, created or promoted on startup. |
| `GROQ_API_KEY` | no | Free Groq key. Without it every AI feature still works using its fallback. |
| `LLM_DAILY_BUDGET` | no | Model calls allowed per day across all features. Default 90. |
| `BALL_INTERVAL_MS` | no | Simulator speed. Default 3000, which is what the brief requires. |
| `PUBLIC_URL` | no | Public URL for the keep-alive ping. Render's own `RENDER_EXTERNAL_URL` is read automatically. |
| `KEEP_ALIVE_MINUTES` | no | How often to ping ourselves. Default 10. |
| `RETENTION_BALLS`, `RETENTION_CHAT` | no | How many rows of each to keep. Default 2000 and 500. |

\* Either the five `DB_*` variables or `DATABASE_URL`.

---

## Test logins

The brief asks for test logins so a reviewer can check both roles. These two accounts are created for that purpose and their passwords are **deliberately public** — they are demo credentials, not secrets. The real secrets (database password, signing key, API key) live only in environment variables.

| Role | Email | Password | What it can do |
| --- | --- | --- | --- |
| Fan | `fan@krikbuzz.dev` | `Krikbuzz-fan-2026` | Predict, chat, ask, appear on the leaderboard. |
| Admin | `admin@krikbuzz.dev` | `Krikbuzz-demo-2026` | Everything a fan can do, plus `POST /api/matches/demo/simulate`, which advances the demo match by one ball. |

You can also create your own fan account from the Log in dialog.

---

## API

The paths and field names are the contract from the brief.

| Method | Path | Auth | Body | Response |
| --- | --- | --- | --- | --- |
| GET | `/api/health` | none | — | `{"status":"ok"}` |
| POST | `/api/auth/signup` | none | `{email,password,name}` | `{token,user}` (201) |
| POST | `/api/auth/login` | none | `{email,password}` | `{token,user}` |
| GET | `/api/auth/me` | bearer | — | `{user}` |
| GET | `/api/matches` | none | — | `{matches:[...]}` |
| GET | `/api/matches/:id/balls?since=<seq>` | none | — | `{balls:[...]}` every ball after `seq`, oldest first |
| GET | `/api/matches/:id/leaderboard` | none | — | `{leaderboard:[...]}` |
| GET | `/api/matches/:id/chat` | none | — | `{messages:[...]}` last 50 |
| POST | `/api/matches/:id/chat` | bearer | `{text}` | `{message}` (201), 422 if moderated, 429 if rate limited |
| POST | `/api/matches/:id/predictions` | bearer | `{innings,over,bucket}` | `{prediction}` (201), 409 if locked or already predicted |
| GET | `/api/matches/:id/predictions/me` | bearer | — | `{nextOver,prediction,recent}` |
| POST | `/api/matches/:id/ask` | optional | `{question}` | `{answer}` |
| POST | `/api/matches/:id/simulate` | admin | — | `{ok:true,ball}` (401 anonymous, 403 fan) |
| GET | `/api/matches/:id/state` | none | — | simulator and connection state |
| WS | `/ws?matchId=<id>&since=<seq>` | none | — | `{type:"ball",seq,...}` and replay of missed balls |

`bucket` is one of `"0-5"`, `"6-10"`, `"11+"`.

---

## Tests

```bash
# unit tests: simulator, scoring, auth, moderation, groundedness
npm test

# contract tests: hits a running server with the exact paths and status codes
BASE_URL=http://localhost:3000 npm run test:contract

# realtime test: 50 websocket clients on the demo match, plus the reconnect replay
BASE_URL=http://localhost:3000 node --test tests/realtime.test.js

# verification matrix: every checklist item, one PASS or FAIL line each, with evidence
BASE_URL=http://localhost:3000 node verify.js
```

The realtime test opens 50 clients at once, checks every ball reached every client, fails if the worst lag passes one second, then reconnects one client that pretends to have missed the last four balls and checks it gets exactly those four, in order, before any live ball.

The contract tests also run against the live link:

```bash
BASE_URL=https://krikbuzz-live-o8gh.onrender.com ADMIN_PASSWORD=Krikbuzz-demo-2026 npm run test:contract
```

---

## AI usage log

The brief allows any AI tool, and asks for a log of where AI helped. This is that log, honestly.

- **Code:** written with an AI coding assistant, working from the brief, file by file. The structure was chosen to be explainable: one file per job, no clever abstractions, comments only where the reason is not obvious.
- **Where AI is used at runtime:** Groq's free API generates ball commentary, answers Ask the Match questions and classifies chat messages. All three have a non-AI fallback so a rate limit can never break a mandatory feature.
- **What was AI-generated and then checked by hand:** the simulator's outcome probabilities, the moderation word list, and the SQL. Each has a unit test or a contract test that proves the behaviour rather than trusting it.
- **What the author must be able to explain** (see `notes/`): the sequence-number replay, why commentary is generated per over and cached, and why the answer check rejects numbers that are not in the facts.

---

## Where to look first

If you are reading this code before the walkthrough, ARCHITECTURE.md ends with a table of the eleven places an interviewer is most likely to open, with the one sentence that explains each.

---

## Project layout

```
src/
  server.js      entry point: HTTP server, WebSocket, simulator, keep-alive
  config.js      every environment variable in one place
  db.js          the only file that talks to Postgres
  schema.sql     tables, created on startup
  auth.js        passwords, tokens, fan/admin checks
  simulator.js   the ball simulator and the prediction scoring rule
  hub.js         the WebSocket hub and the replay logic
  routes.js      every HTTP endpoint
  facts.js       the fact sheet Ask the Match is allowed to use
  llm.js         model calls, caching, budget, moderation, groundedness check
  keepalive.js   the ping that stops the free host from sleeping
public/          the mobile-first client (no build step)
tests/           unit tests and contract tests
notes/           plain-English notes on each file, and the walkthrough cheat sheet
```

---

## Deployment, and why it stays up until 31 January

- **Host:** Render, free web service, one instance. Free plan limits: 512 MB RAM, 0.1 CPU, 750 instance hours per workspace per month, and a service sleeps after 15 minutes without traffic.
- **Database:** Supabase free Postgres, 500 MB. A free project pauses after a week of inactivity; the demo match writes every three seconds, so it never goes inactive.
- **Keep-alive, two parts:** the server calls its own `/api/health` every 10 minutes, which is inbound traffic, so a running service never reaches the 15-minute idle line. A process that has already been stopped cannot wake itself, so an external free monitor also hits `/api/health` every 5 minutes; that is what recovers the service after a deploy or a restart. And if a visitor does arrive during a cold start, the page says so and retries by itself instead of failing.
- **Budget:** 24/7 for a 31-day month is 744 instance hours against a 750-hour allowance. The only way to exceed it is a second free web service in the same workspace.
- **Storage:** a ball every 3 seconds is about 28,800 rows a day. The simulator prunes each match to its newest 2,000 balls and 500 chat messages, which keeps the database at a few megabytes.

---

## Known limits

- One instance only. Scaling out needs Redis pub/sub for the hub (G1), which is not free and not needed for the brief.
- Rate limits are counted in process memory, so they reset on redeploy and are per instance.
- Chat history and the ball feed are pruned to a retention window so a 24/7 demo fits a free database.
- The demo match is a simulation with fixed teams and a fixed script. It loops forever, which is what the brief asks for.
- If the daily model budget is spent, commentary falls back to templates and Ask the Match answers from stored numbers only. Both still work; neither invents anything.
- The live link runs on a free instance. It pings its own health endpoint every ten minutes, which keeps it awake, but after a host restart the first visitor can wait up to a minute while the instance starts and the host shows its own loading page. Nothing is lost: the match resumes from where it stopped.
