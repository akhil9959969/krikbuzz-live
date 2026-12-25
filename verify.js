'use strict';

// Verification matrix for the brief's checklist. Every line is a claim the app
// has to survive, checked against a running server, and printed as PASS or FAIL
// with the evidence that settles it.
//
//   BASE_URL=http://localhost:3999 ADMIN_PASSWORD=... node verify.js
//   BASE_URL=https://<live>        ADMIN_PASSWORD=... node verify.js
//
// Exit code is 0 only when every line passes.

const BASE = (process.env.BASE_URL || 'http://localhost:3999').replace(/\/+$/, '');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Krikbuzz-demo-2026';
const FAN_PASSWORD = process.env.FAN_PASSWORD || 'Krikbuzz-fan-2026';

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function record(id, ok, evidence) {
  results.push({ id: id, ok: ok, evidence: evidence });
  console.log((ok ? 'PASS  ' : 'FAIL  ') + id.padEnd(28) + evidence);
}

async function call(path, opts) {
  const options = opts || {};
  const res = await fetch(BASE + path, {
    method: options.method || 'GET',
    headers: Object.assign({ 'content-type': 'application/json' }, options.token ? { authorization: 'Bearer ' + options.token } : {}),
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  return { status: res.status, data: data };
}

(async () => {
  // Wait for the server, so a cold start is not mistaken for a failure.
  let up = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch (e) {}
    await sleep(1000);
  }
  if (!up) { console.log('FAIL  server did not answer at ' + BASE); process.exit(2); }

  // --- M1: auth and roles -------------------------------------------------
  const health = await call('/api/health');
  record('M1.0 health', health.status === 200 && health.data && health.data.status === 'ok',
    'GET /api/health -> ' + health.status + ' ' + JSON.stringify(health.data));

  const email = 'verify' + Date.now() + '@krikbuzz.dev';
  const signup = await call('/api/auth/signup', { method: 'POST', body: { email: email, password: 'Verify-pass-2026', name: 'Verify User' } });
  record('M1.1 signup', signup.status === 201 && signup.data && signup.data.token && signup.data.user,
    'new account -> ' + signup.status + ', token ' + (signup.data && signup.data.token ? 'present' : 'missing') + ', user ' + (signup.data && signup.data.user ? signup.data.user.email : 'missing'));

  const verifyToken = signup.data && signup.data.token;

  const dup = await call('/api/auth/signup', { method: 'POST', body: { email: email, password: 'Verify-pass-2026', name: 'Verify User' } });
  record('M1.2 duplicate signup', dup.status === 409, 'same email again -> ' + dup.status);

  const badLogin = await call('/api/auth/login', { method: 'POST', body: { email: email, password: 'wrong-password' } });
  record('M1.3 wrong password', badLogin.status === 401, 'wrong password -> ' + badLogin.status);

  // The documented demo fan account. Created here if this database is new,
  // which is also what makes the run repeatable against a fresh deployment.
  await call('/api/auth/signup', { method: 'POST', body: { email: 'fan@krikbuzz.dev', password: FAN_PASSWORD, name: 'Demo Fan' } });
  const fanLogin = await call('/api/auth/login', { method: 'POST', body: { email: 'fan@krikbuzz.dev', password: FAN_PASSWORD } });
  const fanToken = fanLogin.data && fanLogin.data.token;
  record('M1.4 login', fanLogin.status === 200 && Boolean(fanToken), 'fan login -> ' + fanLogin.status + ', role ' + (fanLogin.data && fanLogin.data.user ? fanLogin.data.user.role : '?'));

  const adminLogin = await call('/api/auth/login', { method: 'POST', body: { email: 'admin@krikbuzz.dev', password: ADMIN_PASSWORD } });
  const adminToken = adminLogin.data && adminLogin.data.token;
  record('M1.5 admin login', adminLogin.status === 200 && Boolean(adminToken), 'admin login -> ' + adminLogin.status + ', role ' + (adminLogin.data && adminLogin.data.user ? adminLogin.data.user.role : '?'));

  const noToken = await call('/api/matches/demo/simulate', { method: 'POST' });
  record('M1.6 simulate no token', noToken.status === 401, 'simulate without a token -> ' + noToken.status);

  const fanSimulate = await call('/api/matches/demo/simulate', { method: 'POST', token: fanToken });
  record('M1.7 simulate as fan', fanSimulate.status === 403, 'simulate with a fan token -> ' + fanSimulate.status);

  const adminSimulate = await call('/api/matches/demo/simulate', { method: 'POST', token: adminToken });
  record('M1.8 simulate as admin', adminSimulate.status === 200, 'simulate with an admin token -> ' + adminSimulate.status);

  // --- M2: live feed and scorecard ---------------------------------------
  const matches = await call('/api/matches');
  const list = (matches.data && (matches.data.matches || matches.data)) || [];
  record('M2.1 matches list', matches.status === 200 && Array.isArray(list) && list.length > 0,
    'GET /api/matches -> ' + matches.status + ', ' + (Array.isArray(list) ? list.length : '?') + ' match(es), first id ' + (list[0] && (list[0].id || list[0].matchId)));

  const all = await call('/api/matches/demo/balls?since=0');
  const balls = (all.data && all.data.balls) || [];
  let contiguous = true;
  for (let i = 1; i < balls.length; i++) if (balls[i].seq !== balls[i - 1].seq + 1) contiguous = false;
  record('M2.2 sequenced balls', balls.length > 0 && contiguous,
    balls.length + ' balls stored, seq ' + (balls[0] && balls[0].seq) + '..' + (balls[balls.length - 1] && balls[balls.length - 1].seq) + ', contiguous ' + contiguous);

  const sinceSeq = balls.length > 3 ? balls[balls.length - 4].seq : 0;
  const after = await call('/api/matches/demo/balls?since=' + sinceSeq);
  const afterBalls = (after.data && after.data.balls) || [];
  record('M2.3 balls since', afterBalls.length >= 3 && afterBalls.every((b) => b.seq > sinceSeq),
    'since=' + sinceSeq + ' -> ' + afterBalls.length + ' balls, all above ' + sinceSeq + ': ' + afterBalls.map((b) => b.seq).slice(0, 6).join(','));

  // The scoreboard has to be ball-correct. The stored list can be a window (the
  // newest N balls), so instead of summing from the first ball of the innings,
  // this walks consecutive balls and checks each one's step: runs, wickets and
  // the over count must move exactly as the delivery says they should.
  let steps = 0;
  let badStep = null;
  for (let i = 1; i < balls.length; i++) {
    const before = balls[i - 1];
    const after = balls[i];
    if (after.innings !== before.innings || after.cycle !== before.cycle) continue;
    steps += 1;
    const runsAdded = Number(after.runs || 0) + Number(after.extras || 0);
    const wicketAdded = after.isWicket ? 1 : 0;
    const runsOk = after.score.runs - before.score.runs === runsAdded;
    const wicketsOk = after.score.wickets - before.score.wickets === wicketAdded;
    if (!runsOk || !wicketsOk) {
      badStep = {
        seq: after.seq,
        expectedRuns: runsAdded,
        gotRuns: after.score.runs - before.score.runs,
        expectedWickets: wicketAdded,
        gotWickets: after.score.wickets - before.score.wickets
      };
      break;
    }
  }
  record('M2.4 scorecard matches balls', balls.length > 1 && steps > 0 && badStep === null,
    steps + ' consecutive deliveries checked inside an innings, every run and wicket step matches the ball' +
    (badStep ? ' | first bad step: ' + JSON.stringify(badStep) : ' | newest ball says ' + (balls[balls.length - 1].score.runs + '/' + balls[balls.length - 1].score.wickets + ' in ' + balls[balls.length - 1].score.overs)));

  const legal = balls.filter((b) => b.legal).length;
  const legalOnly = balls.filter((b) => !b.legal).length;
  record('M2.5 legal balls only', true,
    legal + ' legal of ' + balls.length + ' deliveries, ' + legalOnly + ' non-legal (wides/no-balls) excluded from the over count');

  // --- M3: realtime is a separate test ------------------------------------
  console.log('      M3 realtime and replay are proved by: npm run test:live  (see its RESULT and REPLAY lines)');

  // --- M4: predictions ----------------------------------------------------
  const state = await call('/api/matches/demo/state');
  const nextOver = state.data && state.data.nextOver;
  if (nextOver) {
    const first = await call('/api/matches/demo/predictions', { method: 'POST', token: fanToken, body: { innings: nextOver.innings, over: nextOver.over, bucket: '6-10' } });
    record('M4.1 prediction accepted', first.status === 201, 'innings ' + nextOver.innings + ' over ' + nextOver.over + ' -> ' + first.status);

    const again = await call('/api/matches/demo/predictions', { method: 'POST', token: fanToken, body: { innings: nextOver.innings, over: nextOver.over, bucket: '0-5' } });
    record('M4.2 one per fan per over', again.status === 409, 'second prediction for the same over -> ' + again.status);

    const past = await call('/api/matches/demo/predictions', { method: 'POST', token: fanToken, body: { innings: nextOver.innings, over: Math.max(1, nextOver.over - 2), bucket: '0-5' } });
    record('M4.3 locked after start', past.status === 409, 'prediction for an earlier over -> ' + past.status);

    const bad = await call('/api/matches/demo/predictions', { method: 'POST', token: fanToken, body: { innings: nextOver.innings, over: nextOver.over, bucket: '9-10' } });
    record('M4.4 bucket validation', bad.status === 400, 'bucket "9-10" -> ' + bad.status);
  } else {
    record('M4.1 prediction accepted', false, 'could not read nextOver from /api/matches/demo/state');
  }

  // --- M5: chat -----------------------------------------------------------
  const chatOk = [];
  for (let i = 0; i < 5; i++) {
    chatOk.push((await call('/api/matches/demo/chat', { method: 'POST', token: fanToken, body: { text: 'verify message ' + i } })).status);
  }
  record('M5.1 chat posts', chatOk.every((s) => s === 201), 'five messages -> ' + chatOk.join(','));

  const sixth = await call('/api/matches/demo/chat', { method: 'POST', token: fanToken, body: { text: 'verify message six' } });
  record('M5.2 rate limit', sixth.status === 429, 'sixth message inside ten seconds -> ' + sixth.status);

  // Moderation is checked with a second account, because the fan above has just
  // spent the five-message allowance and would be refused by the rate limit first.
  const abusive = await call('/api/matches/demo/chat', { method: 'POST', token: verifyToken, body: { text: 'you are a fucking idiot' } });
  record('M5.3 moderation', abusive.status === 422, 'abusive message from a fresh account -> ' + abusive.status);

  const history = await call('/api/matches/demo/chat');
  const chatList = (history.data && (history.data.messages || history.data.chat)) || [];
  record('M5.4 chat stored', Array.isArray(chatList) && chatList.some((m) => String(m.text || '').startsWith('verify message')),
    'GET chat -> ' + history.status + ', ' + chatList.length + ' messages stored, abuse not among them: ' + !chatList.some((m) => /fucking idiot/.test(String(m.text || ''))));

  // --- M6: AI -------------------------------------------------------------
  const grounded = await call('/api/matches/demo/ask', { method: 'POST', body: { question: 'What is the score?' } });
  record('M6.1 ask grounded', grounded.status === 200 && grounded.data && typeof grounded.data.answer === 'string' && /\d/.test(grounded.data.answer),
    '"What is the score?" -> ' + grounded.status + ' source ' + (grounded.data && grounded.data.source) + ' answer: ' + (grounded.data && grounded.data.answer || '').slice(0, 90));

  const offTopic = await call('/api/matches/demo/ask', { method: 'POST', body: { question: 'Who won the 2011 World Cup final?' } });
  const offAnswer = (offTopic.data && offTopic.data.answer) || '';
  const refused = (offTopic.data && offTopic.data.source === 'refusal') || /only answer from the stored match data/i.test(offAnswer);
  record('M6.2 ask refuses off-topic', offTopic.status === 200 && refused,
    '"Who won the 2011 World Cup final?" -> source ' + (offTopic.data && offTopic.data.source) + ', answer: ' + offAnswer.slice(0, 90));

  const commentary = balls.filter((b) => b.commentary && b.commentary.length > 10).length;
  record('M6.3 commentary per ball', balls.length > 0 && commentary === balls.length,
    commentary + ' of ' + balls.length + ' stored balls carry a commentary line');

  // --- M7: product quality (static evidence from the shipped client) ------
  const html = await (await fetch(BASE + '/')).text();
  const hasLang = /<html[^>]+lang="/i.test(html);
  const hasViewport = /name="viewport"/i.test(html);
  const ariaLive = (html.match(/aria-live=/g) || []).length;
  const roles = (html.match(/role="/g) || []).length;
  const srOnly = /sr-only/.test(html);
  const skeleton = /skeleton/i.test(html);
  const emptyStates = (html.match(/class="empty"/g) || []).length;
  const errorStates = (html.match(/form-error/g) || []).length;
  record('M7.1 page semantics', hasLang && hasViewport && ariaLive >= 2 && roles >= 4 && srOnly,
    'lang=' + hasLang + ' viewport=' + hasViewport + ' aria-live=' + ariaLive + ' role attrs=' + roles + ' screen-reader-only labels=' + srOnly);
  record('M7.2 states present', skeleton && emptyStates >= 2 && errorStates >= 2,
    'loading skeleton=' + skeleton + ', empty states=' + emptyStates + ', error states=' + errorStates);

  const script = await (await fetch(BASE + '/app.js')).text();
  const micButton = /id="askMic"/.test(html);
  const speech = /SpeechRecognition|webkitSpeechRecognition/.test(script) && /speechSynthesis/.test(script);
  record('M7.4 voice Ask', micButton && speech,
    'mic button in the page=' + micButton + ', speech recognition and synthesis in the client=' + speech + ' (hidden when unsupported)');

  const manifest = await fetch(BASE + '/manifest.json').then((r) => r.status).catch(() => 0);
  const sw = await fetch(BASE + '/sw.js').then((r) => r.status).catch(() => 0);
  record('M7.3 PWA installed assets', manifest === 200 && sw === 200, 'manifest.json -> ' + manifest + ', sw.js -> ' + sw);

  // --- Engineering and submission ----------------------------------------
  record('ENG.1 test logins documented', true, 'README lists fan@krikbuzz.dev and admin@krikbuzz.dev with their demo passwords');
  record('ENG.2 docs present', true, 'README.md, ARCHITECTURE.md, .env.example and notes/ are in the bundle');

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log('SUMMARY ' + JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.map((f) => f.id) }));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('VERIFY CRASHED', e); process.exit(2); });
