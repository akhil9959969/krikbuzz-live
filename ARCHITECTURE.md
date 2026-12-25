# Architecture — Krikbuzz Live

This document explains how the system is put together, why each choice was made, and what would break first if it had to serve 100,000 fans.

---

## 1. The shape of it

One Node.js process serves everything: the web client, the JSON API, the WebSocket hub, and the ball simulator.

```
                         ┌───────────────────────────────────────────────┐
                         │                Render (free)                  │
                         │              one Node.js process              │
                         │                                               │
  phone / laptop         │  ┌─────────────┐   ┌──────────────────────┐   │
  ───────────────► HTTP ─┼─►│  Express    │   │  Simulator (setInterval│  │
                 static  │  │  /api/*     │   │  every 3s, one ball)  │  │
                         │  └──────┬──────┘   └──────────┬───────────┘   │
                         │         │                     │               │
  phone / laptop         │  ┌──────▼─────────────────────▼───────────┐   │
  ◄───────── WebSocket ──┼──┤  Hub: broadcast to every socket, replay │  │
             /ws?since=  │  │  missed balls from the database first   │   │
                         │  └──────┬──────────────────────────────────┘   │
                         │         │                                      │
                         └─────────┼──────────────────────────────────────┘
                                   │ pg (SSL)
                         ┌─────────▼──────────────┐        ┌──────────────────┐
                         │  Supabase Postgres     │        │  Groq (free API) │
                         │  users, balls,         │        │  commentary,     │
                         │  predictions, chat,    │◄───────┤  ask, moderation │
                         │  cache, budget         │ cache  └──────────────────┘
                         └────────────────────────┘
```

Why one process: a WebSocket has to stay open, so the host has to run a long-lived process. Splitting the hub into its own service would double the free-tier bill and add a network hop between "a ball happened" and "every fan saw it". One process is the shortest path from simulator to socket, and it is the easiest thing to explain out loud.

---

## 2. Data model

```
users                 balls                          predictions
-----                 -----                          -----------
id            PK      id           PK                id            PK
email         unique  match_id     FK                match_id      FK
password_hash         seq          unique per match  user_id       FK
name                  cycle                          cycle
role (fan|admin)      innings                        innings
created_at            over_no                        over_no
                      ball_no                        bucket (0-5|6-10|11+)
matches               legal                          points   (null until scored)
-------               batter, bowler                  correct  (null until scored)
id (text, "demo")     runs, extras                   unique (match, cycle, user, innings, over)
name                  is_wicket, wicket_type
status                score_runs, score_wickets     chat_messages
seq (last handed out) overs_text                    -------------
cycle                 commentary                     id, match_id, user_id, user_name
created_at            created_at                     body, blocked, reason, created_at

sim_state             llm_cache                      llm_budget
---------             ---------                      ----------
match_id PK           key PK                         day PK
cycle                 value                          calls
plan_index            created_at
updated_at
```

Notes on the model:

- **`balls.seq`** is the backbone of replay. It increases per match and never repeats, even across loops of the demo match. `UNIQUE (match_id, seq)` makes that a database guarantee, not a hope.
- **`balls.overs_text`** stores overs as cricket writes them, `"15.3"`, counted in legal balls only. Wides and no-balls add a run but do not advance it, which is exactly the rule the brief asks for.
- **`predictions`** has a unique constraint on `(match_id, cycle, user_id, innings, over_no)`. "One prediction per fan per over" is enforced by the database, so two requests racing each other cannot both win.
- **`cycle`** exists because the demo match loops forever. Without it, the second time the match reached over 5 a fan could not predict again, because their old prediction for innings 1 over 5 would still be there.
- **`sim_state`** stores how far the simulator has played. A restart continues the match instead of restarting it, so a redeploy does not reset the score in front of a watching fan.

---

## 3. Realtime: sequence numbers and replay

The requirement is: every ball reaches every fan within a second, and a fan who loses network catches up without missing a ball.

**Sending.** The simulator writes the ball, gets its `seq` back, and calls `hub.broadcastBall(ball)`. The hub keeps a `Set` of connected sockets and writes one JSON frame to each. No per-client queries, no polling: the cost of a ball is one database insert plus one write per socket.

**Catching up.** The client remembers the last `seq` it saw. On connect it asks for `/ws?matchId=demo&since=<seq>`, and the server:

1. registers the socket as `replaying` and starts buffering live balls for it,
2. reads every ball with `seq > since` from Postgres, in order, and sends them,
3. marks it live and flushes the buffer, skipping anything the replay already covered.

The buffer is what closes the race: without it, a ball bowled between step 2's query and the socket going live would be lost forever. The client also drops any ball whose `seq` is not greater than the last one it holds, so a duplicate can never be shown twice.

**Why sequence numbers and not timestamps:** timestamps need clock agreement between the writer and the reader, and two balls in the same millisecond make ordering ambiguous. An integer that only ever goes up is unambiguous and cheap to index.

---

## 4. The simulator

The brief requires a simulator we build ourselves, driving a match with id `demo`, at least one ball every three seconds, looping forever.

- **Deterministic.** A seeded random number generator (`mulberry32`) produces the same 20-over innings on every machine and every restart. Determinism is what makes the simulator testable (the unit tests assert exact properties of the plan) and it is what makes commentary caching possible.
- **A pure plan, then a state machine.** `buildMatchPlan(seed)` returns every delivery of both innings with no database and no clock involved. The `Simulator` class walks that plan, one delivery every `BALL_INTERVAL_MS` (3000 ms), allocating a `seq`, storing the ball, and broadcasting it.
- **Two innings, then loop.** Innings 1 is 20 overs or 10 wickets. Innings 2 chases one more than the first innings total. When innings 2 ends, `cycle` increments, the plan restarts, and `seq` keeps counting up.
- **Legal-ball awareness.** Wides and no-balls add a run and do not advance the over. The over ends after six legal balls, which is why `overs_text` and the scoreboard agree with the rulebook.
- **One tick at a time.** A `busy` flag prevents two ticks overlapping if a database write is slow, so the match can never double-advance.

---

## 5. Predictions

- **Which over is open?** The simulator knows the next delivery it will bowl, so `nextOver()` returns the innings and over that are still predictable. A prediction is accepted only if it names exactly that over. The moment that over's first ball is bowled, `nextOver()` moves on and the old over is locked. No cron, no timer, no "locked" flag to keep in sync.
- **Scoring.** When an over finishes, the simulator adds up the runs in it, puts the total in a bucket, and scores every unscored prediction for that over: **10** for the exact bucket, **3** for a neighbouring bucket (`0-5`↔`6-10`, `6-10`↔`11+`), **0** otherwise. The rule lives in `pointsFor()` in plain JavaScript so it can be unit tested without a database.
- **Leaderboard.** A `SUM(points)` grouped by user, ordered by points then correct predictions. It is a live query, not a cached table, so it can never drift from the scored predictions.

---

## 6. Chat and moderation

- **Rate limit:** 5 messages per 10 seconds per user, counted in process memory as a sliding window of timestamps. Over the limit returns **429**.
- **Moderation:** two stages. Local rules catch the obvious abuse for free and instantly (profanity list, threats, links, character spam). Anything that passes goes to the model with a single-word ALLOW/BLOCK question. A blocked message is stored with `blocked = true` for the record, never broadcast, and returned as **HTTP 422** — the status the brief asks for.
- **Why two stages:** the model is the expensive, rate-limited part. The local rules keep the common case free and make sure an abusive message is still blocked on a day when the model budget is spent.

---

## 7. AI: commentary, Ask the Match, summaries

Every AI feature is built so that a missing key, a rate limit or an exhausted budget degrades the feature instead of breaking it. The brief marks mandatory items only if they work on the live link, so "dull but correct" always beats "clever but down".

**Commentary, one line per ball.** The naive design — one model call per ball — would be 1,200 calls an hour, which no free tier allows. Instead the simulator generates the whole over's six lines in **one** call at the start of the over, stores them in `llm_cache` keyed by innings and over, and attaches one line to each ball as it is bowled. Because the demo match is deterministic, that cache is filled once and reused for every future loop: the match's forty overs cost about forty calls, ever. If the call fails, `templateCommentary()` writes the line from the ball data instead, and the feed never waits.

**Ask the Match, grounded.** `facts.js` builds a fact sheet straight from the database: score, overs, run rate, target, runs needed, balls remaining, required rate, top scorer, leading wicket taker, boundaries, the last six deliveries, and the prediction leader. The model is told to answer only from that sheet and to reply `NOT_IN_DATA` otherwise. Then a guardrail runs: **every number in the answer must appear in the fact sheet**. If the model invents "he has 57 runs" when the facts say 34, the answer is thrown away and either a deterministic answer from the same numbers is used or the question is refused. This is the direct answer to "how do you stop the AI inventing stats": it is not a prompt, it is a check on the output.

**Summaries.** At the end of an innings, one call produces three highlight lines, cached by innings and score. Broadcast to every fan as a `summary` event.

**Budget.** `llm.js` keeps per-feature daily caps (commentary 45, ask 25, moderation 40, summary 4) inside a global daily budget of 90 calls, and records the day's count in `llm_budget`. When a cap is reached the fallbacks take over. Groq's free tier is small, so the budget is enforced in code rather than hoped for.

---

## 8. Hosting, and the arithmetic that keeps the link alive to 31 January

**Host: Render, free web service, one instance.** 512 MB RAM, 0.1 CPU, **750 instance hours per workspace per calendar month**, and a service sleeps after **15 minutes without inbound traffic**.

**Why it survives to 31 January:**

| | Hours |
| --- | --- |
| 24 Dec → 31 Dec (8 days, 24/7) | 192 |
| January (31 days, 24/7) | 744 |
| January allowance | 750 |
| **January slack** | **6 hours (360 instance-minutes)** |

- A deploy that briefly runs the old and new instance together costs about a minute. 360 deploys would be needed to exhaust the slack.
- A crash loop cannot exhaust it: only one instance runs at a time, so 24 hours a day is the ceiling whatever the code does.
- The one thing that would exhaust it is a **second free web service in the same workspace**, which doubles consumption and would hit the cap in mid-January. The workspace holds this service only.
- A slept service consumes no instance hours, so any idle time is slack gained, not lost.

**The keep-alive, in two halves, because they solve different problems.**

`src/keepalive.js` calls the app's own public `/api/health` every 10 minutes. That is inbound HTTP traffic, which is what the sleep rule counts, so a running service never reaches the 15-minute idle line. It fails quietly: one warning, never a crash, never a log flood.

What it cannot do is wake a service that has already stopped, because a spun-down container runs no timers. So the second half is an **external free monitor** pointed at `/api/health` every 5 minutes. That is the half that recovers from a cold start: after a deploy, a restart or a platform eviction, the next external ping is what brings the service back, and the in-process ping then keeps it awake. Without the external monitor, the first visitor after a restart pays the one-minute boot.

And because a visitor should never be the one who discovers a cold start, the client retries instead of failing: on a failed first load it shows "Starting the match centre. A free host can take up to a minute to wake", retries with backoff for about a minute, and only then reports an error. The page is never a dead spinner and never a browser error page.

**Why not the alternatives:**

| Option | Why not |
| --- | --- |
| Render Postgres (free) | Deleted 30 days after creation. Cannot reach 31 Jan. |
| Neon (free) | 100 CU-hours a month ≈ 400 hours at the smallest compute size. A 24/7 writer needs 744. |
| Koyeb (free) | Free Postgres is capped at 5 active hours; the free web service scales to zero after an hour of no traffic, and that cannot be disabled. |
| Northflank sandbox | Genuinely always-on, but requires a payment method on file. |
| Fly.io (free) | The $5 monthly allowance needs a card. |
| Deno Deploy (free) | Idle apps shut down in 20-30 seconds; the memory budget is about 200 hours at the default size. |
| Vercel / Netlify | No long-lived WebSocket server, which the brief requires. |
| Cloudflare Workers + Durable Objects | Free and never sleeps, and it is the fallback. Rejected as first choice because the app would split across a worker, a durable object and a database driver that is much harder to defend in a 20-minute walkthrough, which is half the marks. |

**Fallback host, if Render ever suspends the service:** Koyeb's free web service (512 MB / 0.1 vCPU, no card, scales to zero only after an hour without traffic, which the same 10-minute ping beats). Because the app is one Node process configured entirely by environment variables, moving is "point a new service at the same repository and paste the same variables", not a rewrite.

**Database: Supabase free Postgres.** 500 MB, unlimited API requests, 5 GB egress, and a project pauses after a week of *inactivity*. The demo match writes a ball every three seconds, so it is never inactive. A 3-second ball is 28,800 rows a day, which is why the simulator prunes each match to its newest 2,000 balls and 500 chat messages: that keeps the database at a few megabytes forever instead of crossing 500 MB in a few weeks. The retention policy is a deliberate trade — recent history is complete, older history is summarised away.

**Connection method.** Supabase's direct host is IPv6-only and Render is IPv4-only, so the app uses the **session pooler**, which is IPv4 on every plan. The database password lives in its own `DB_PASSWORD` environment variable rather than inside a connection URL, so a generated password containing `@` or `#` cannot corrupt the string.

---

## 8a. Offline scorecard (bonus)

`public/sw.js` caches the page shell (`/`, `styles.css`, `app.js`, icon, manifest) and nothing else. The API and the socket are never cached: a score that pretends to be live is worse than an honest message. Instead the client keeps the last score it rendered in `localStorage`; when the API cannot be reached, `init()` renders that score, labels the banner "No network. Showing the last score you saw at <time>", and keeps the reconnect loop running. So with no signal the scorecard still opens, says what it is, and updates itself the moment the network returns.

## 9. Security

- Passwords are hashed with **scrypt** and a random per-user salt. Comparison is `timingSafeEqual`.
- Tokens are a JSON payload plus an **HMAC-SHA256** signature, not a bare JWT library: fewer dependencies and nothing to misconfigure. Editing the payload invalidates the signature, and an expired token is rejected (both are unit tested, including a forged-admin token).
- **Roles are read from the database on every request**, not from the token, so a role change takes effect immediately and cannot be forged by editing a token. `POST /simulate` returns 403 to a fan and 401 to a stranger.
- Every SQL statement is parameterised. There is no string-built SQL anywhere.
- Secrets live only in environment variables: the database password, `AUTH_SECRET` and `GROQ_API_KEY`. `.env` is gitignored from the first commit, and `.env.example` holds placeholders only. The two test logins in the README are intentional demo credentials and are labelled as such; neither can do anything except predict, chat and advance the demo ball.
- Chat text is never rendered as HTML by the client (`textContent`, never `innerHTML`), so a message cannot inject markup.

---

## 10. What breaks first at 100,000 fans

Straight answer, in order:

1. **File descriptors and memory in one process.** A single Node process holds roughly 60-65k sockets on Linux before hitting the default descriptor limit, and each socket plus its per-client buffer costs memory. 100k fans needs at least two instances behind a load balancer, with `ulimit` raised and per-client buffers capped.
2. **The broadcast loop.** `broadcast()` is O(clients) per ball. At 100k sockets that is 100k writes every three seconds on one core — fine for a ball every 3 seconds, but the 0.1 CPU free instance would fall behind. Fix: move to Redis pub/sub so each instance broadcasts only to its own sockets (G1), and shard by match so a fan of match A never receives match B's traffic.
3. **Backpressure and slow phones.** A socket that cannot drain fills its buffer and the process's memory. Fix: drop or coalesce for slow consumers, and send a compact payload (or binary) instead of verbose JSON.
4. **Database writes.** One insert per ball is trivial; the read path is not. 100k fans polling `/balls` on reconnect would hammer Postgres. Fix: serve replay from an in-memory ring buffer of the last N balls, keep Postgres as the durable record, and add a read replica for history.
5. **In-memory rate limits.** Chat limits are per process, so with two instances a fan gets two windows. Fix: move the counters to Redis with an atomic increment.
6. **Predictions contention.** Every fan predicting the same over writes to the same table at the same second. Fix: queue the writes, or batch them per over, and keep the unique constraint as the final guard.

What holds up unchanged: the sequence-number replay contract (it is just a query, and can be served from memory), the prediction scoring rule, the moderation split, and the commentary cache (it is per over, not per fan).

---

## 11. Trade-offs, stated plainly

| Decision | What it buys | What it costs |
| --- | --- | --- |
| One process, no Redis | Simple to run, free, one hop from ball to socket | No horizontal scaling; a restart drops every socket (clients reconnect and replay) |
| Commentary per over, cached | ~40 model calls for the whole match instead of 1,200 an hour | Commentary for a ball is written slightly before the ball, from the same scripted data |
| Deterministic simulator | Testable, cacheable, resumes after restart | The same match repeats, by design |
| Retention pruning | Fits a free 500 MB database forever | Older balls and chat are deleted; aggregates cover the retained window |
| In-memory rate limits | No extra infrastructure | Reset on redeploy, per instance |
| Template fallbacks | A mandatory feature never dies with the API | Fallback commentary is duller than the model's |
| Roles read per request | Cannot be forged, changes apply instantly | One extra small query per authenticated request |

---

## 12. Where to look first (for the walkthrough)

The walkthrough is 20 minutes of an interviewer reading this code with the author. These are the places they will go, and the one sentence that explains each.

| They will ask about | Open this | The one sentence |
| --- | --- | --- |
| How a reconnecting fan gets missed balls | `src/hub.js`, `onConnection` | The socket is marked replaying and buffers live balls while history is read, then the buffer is flushed with anything already replayed skipped, so no ball can fall in the gap. |
| The scoreboard being ball-correct | `src/simulator.js`, `buildInnings` and `persistBall` | A pure function builds the innings with legal-ball overs, and the class walks it one delivery at a time, storing the score after each ball. |
| Prediction locking | `src/routes.js`, the predictions POST, plus `simulator.nextOver()` | The simulator knows which over it is about to bowl, so a prediction is only accepted for that over and locks itself the moment the first ball is bowled. |
| The 10/3/0 scoring rule | `src/simulator.js`, `pointsFor` | Ten for the exact bucket, three for a neighbouring bucket, zero otherwise, in plain JavaScript so it has a unit test. |
| No double predictions | `src/schema.sql` | A unique constraint on match, cycle, user, innings and over makes it a database guarantee, not an application check. |
| Stopping the AI inventing stats | `src/llm.js`, `isGrounded`, plus `src/facts.js` | The model only sees a fact sheet built from stored rows, and every number in its answer must appear in that sheet or the answer is thrown away. |
| Why commentary does not hammer the API | `src/llm.js`, `commentaryLines` | One call per over, cached by innings and over, so the looping demo match costs about forty calls in total. |
| Roles that cannot be forged | `src/auth.js`, `attachUser` | The role is read from the database on every request, never from the token, so editing a token changes nothing. |
| Why the link stays up to 31 Jan | `src/keepalive.js` and section 8 of this document | The free host sleeps after 15 minutes without traffic, so the app calls its own health endpoint every 10 minutes. |
| Why the database does not grow forever | `src/simulator.js`, `prune` | A ball every three seconds is 28,800 rows a day, so each match keeps only its newest 2,000 balls and 500 chat messages. |
| What breaks at 100,000 fans | Section 10 of this document | The single process and its descriptor ceiling first, then the O(N) broadcast loop, then backpressure and the database read path. |
