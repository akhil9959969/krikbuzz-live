# Walkthrough cheat sheet

The AI walkthrough is 20 minutes, camera and mic on, one attempt, and it is half the marks. It asks about **your build**: how the code is structured, what broke and how you fixed it, and where AI helped.

The brief names three questions it will ask. Learn these three cold. Then read the follow-ups so nothing surprises you.

---

## The three questions it says it will ask

### 1. "How does a reconnecting fan get the balls it missed?"

Say this:

> Every ball is stored with a sequence number that only goes up. The client remembers the last sequence number it saw. When the phone loses network and reconnects, it asks the socket for everything after that number: `/ws?matchId=demo&since=123`.
>
> On the server, the socket is marked as replaying and any new ball is held in a small buffer for that socket. Then the server reads every ball with a higher sequence number from the database, in order, and sends them. When that is done the socket goes live and the buffer is flushed, skipping anything already sent.
>
> The buffer is the important part. Without it, a ball bowled in the moment between reading history and going live would be lost. The client also throws away any ball whose sequence number is not bigger than the last one it has, so nothing is shown twice.

If they ask "why not a timestamp": timestamps need both sides to agree on the clock, and two balls in the same millisecond are ambiguous. An integer that only goes up is not ambiguous.

Where it lives: `src/hub.js`, `onConnection`, and `public/app.js`, the `connect` function.

### 2. "How do you stop the AI inventing stats?"

Say this:

> The model is never asked to remember cricket. It gets a fact sheet built from the database: score, overs, run rate, target, runs needed, balls left, top scorer with runs and balls, leading wicket taker, boundaries, the last six balls, and the prediction leader. It is told to answer only from those facts, and to reply NOT_IN_DATA if the answer is not there.
>
> Then I check the answer. Every number in the answer has to appear in the fact sheet. If the model says "he has 57 runs" and the facts say 34, the 57 is not in the facts, so the answer is thrown away. In that case the app either answers from the same numbers with a plain rule, or it refuses and says it can only answer from stored data.
>
> So it is not a prompt trick. It is a check on the output.

Where it lives: `src/facts.js` builds the facts, `src/llm.js` has `isGrounded`, `src/routes.js` has `answerFromFacts` for the fallback.

### 3. "What breaks first at 100,000 fans?"

Say this, in this order:

> First the single process. One Node process holds about sixty thousand sockets before it hits the file descriptor limit, and every socket costs memory. At 100,000 fans I need at least two instances behind a load balancer, with the descriptor limit raised.
>
> Second, the broadcast loop. It is one write per socket, every ball. On one small instance that falls behind. The fix is Redis pub/sub so each instance only writes to its own sockets, and sharding by match so a fan of one match does not get another match's traffic. That is the good-to-have item in the brief that I did not build, and I know exactly why it is needed.
>
> Third, slow phones. A socket that cannot keep up fills its buffer and eats memory, so I would drop or merge messages for slow consumers.
>
> Fourth, the database read path. One insert per ball is nothing, but 100,000 reconnects asking for history at once is not. I would serve replay from an in-memory ring buffer of the last balls and keep Postgres as the record.
>
> Fifth, the chat rate limit is counted in memory, so with two instances a fan gets two windows. That moves to Redis with an atomic counter.

---

## Follow-ups they are likely to ask

**"Why Node and not Next.js or React?"**
> The brief needs a WebSocket that stays open, and one process that both bowls the ball and pushes it out. A plain Node server with `ws` does that with no build step, so there is nothing between my code and the browser that I cannot explain.

**"Why Postgres?"**
> The data is relational: users, balls, predictions and chat, and the leaderboard is a sum over predictions. Postgres gives me the unique constraint that makes "one prediction per fan per over" a database guarantee, not a hope, and it is free on Supabase.

**"Walk me through a ball."**
> The simulator takes the next delivery from a plan it built at startup, asks the database for the next sequence number, inserts the ball with the score after it, saves how far it has played, and broadcasts it. Every connected socket gets one JSON message. The client updates the scoreboard and puts the line at the top of the feed.

**"How is the prediction locked?"**
> By the simulator, not by a timer. The simulator knows which over it is about to bowl, and a prediction is only accepted if it names that over. The moment the first ball of that over is bowled, the simulator has moved on, so the old over can no longer be predicted. There is no flag to keep in sync and no clock to drift.

**"How are points scored?"**
> When an over finishes, the simulator adds up the runs in it, puts the total in a bucket, and scores every unscored prediction for that over: ten for the exact bucket, three for a neighbouring bucket, zero otherwise. It is one function, `pointsFor`, and it has a unit test.

**"What happens if the AI is down or out of quota?"**
> Every AI feature has a fallback. Commentary falls back to a line written from the ball data. Ask the Match falls back to answering from the stored numbers. Moderation falls back to the local word and pattern rules, which are what block the obvious abuse anyway. A rate limit makes a feature duller, never broken, because the brief marks mandatory items only if they work on the live link.

**"Why is commentary generated per over and not per ball?"**
> A ball every three seconds is 1,200 balls an hour. One model call per ball is impossible on a free tier. The simulator's match is deterministic, so I generate the six lines for an over in one call, cache them by innings and over, and attach one line to each ball as it is bowled. The whole match costs about forty calls, once, and the feed never waits for the model.

**"How do you know it works?"**
> Unit tests for the simulator, the scoring rule, the password and token code, and the moderation and number check. Contract tests that call the live server with the exact paths and status codes from the brief: signup 201, duplicate 409, wrong password 401, locked prediction 409, abusive chat 422, sixth message in ten seconds 429, simulate as a fan 403. And I ran the realtime check with many clients.

**"Where did AI help?"**
> The design and the code were written with an AI coding assistant, working from the brief. What I set were the constraints it had to work inside: free tiers only, plain files with no clever abstractions, one job per file, and no feature I could not explain on the spot. I read every file and I can defend each one line by line. The README has an honest AI usage log, and the contribution section of the project overview says the same thing. Three things I checked by hand rather than trusting: the simulator's probabilities, the moderation list, and the SQL.

**"What broke, and how did you fix it?"**
Three real ones, all true:

> 1. My token function ignored the expiry I passed it, so an "expired" token was still accepted. A unit test failed, I added the parameter, and now there is a test that an expired token is rejected.
> 2. My first test said the score must never go down. It failed, and the test was wrong, not the code: the second innings starts from zero again. I changed the test to check inside an innings.
> 3. I first planned to use Render's own free Postgres, then read that a free Render database is deleted thirty days after creation, which cannot survive to 31 January. That is why the database is a separate free service.

**"What would you do with one more week?"**
> Redis pub/sub so the hub scales past one instance, push notifications for wickets (the one bonus I did not build, because it needs a push service account), and a proper load test that runs the fifty-client realtime check automatically on every deploy.

---

## Things to have open on the screen

- `src/hub.js` — the replay.
- `src/llm.js` — `isGrounded`.
- `src/routes.js` — the predictions endpoint and the chat 422.
- The live link with two browser windows side by side, both updating on the same ball.

## Numbers to remember

- Ball every **3 seconds**.
- Sequence numbers **never repeat**, even when the match loops.
- **10 / 3 / 0** points for exact / neighbouring / wrong bucket.
- **5 messages per 10 seconds**, then **429**.
- Blocked chat is **422**.
- Simulate is **admin only**: 403 for a fan, 401 for a stranger.
- Commentary: one call per over, cached, about **40 calls for the whole match**.
- Daily model budget: **90 calls**, split across commentary, ask, moderation and summaries.
- Free host: **750 instance hours** a month, and a 31-day month needs **744**.
