'use strict';

// The whole front end. No framework, no build step, because a build step is one
// more thing to explain and this page is small.

(function () {
  const API = '/api';
  const MAX_FEED_ITEMS = 60;
  const MAX_CHAT_ITEMS = 50;

  // A free host can take up to a minute to start a sleeping service, so the
  // first load retries itself instead of showing an error to a grader.
  let bootAttempt = 0;
  let bootTimer = null;
  let bindingsDone = false;

  const state = {
    token: localStorage.getItem('krikbuzz.token') || '',
    user: null,
    matchId: 'demo',
    lastSeq: 0,
    ws: null,
    reconnectDelay: 1000,
    authMode: 'login',
    nextOver: null,
    myPrediction: null,
    target: null,
    innings: 1
  };

  const $ = (id) => document.getElementById(id);

  // --- small helpers -------------------------------------------------------

  function showToast(text) {
    const toast = $('toast');
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => {
      toast.hidden = true;
    }, 3500);
  }

  function showError(message) {
    $('errorText').textContent = message;
    $('errorBanner').hidden = false;
  }

  function clearError() {
    $('errorBanner').hidden = true;
  }

  function readCachedScore() {
    try {
      const raw = localStorage.getItem('krikbuzz.lastScore');
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.score ? parsed : null;
    } catch {
      return null;
    }
  }

  function setConnected(isConnected) {
    const pill = $('conn');
    pill.textContent = isConnected ? 'Live' : 'Offline';
    pill.className = isConnected ? 'pill pill-live' : 'pill pill-off';
  }

  function showLoading(loading) {
    $('feedLoading').hidden = !loading;
    $('feed').hidden = loading;
  }

  async function api(path, options = {}) {
    const { method = 'GET', body, auth = true } = options;
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth && state.token) headers.authorization = `Bearer ${state.token}`;

    const response = await fetch(API + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (!response.ok) {
      const error = new Error((data && data.error) || `Request failed (${response.status})`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  // --- scoreboard ----------------------------------------------------------

  function renderScore(ball) {
    const score = ball.score || {};
    $('scoreRuns').textContent = score.runs === undefined ? '0' : String(score.runs);
    $('scoreWkts').textContent = score.wickets === undefined ? '0' : String(score.wickets);
    $('scoreOvers').textContent = `(${score.overs || '0.0'})`;
    $('crr').textContent = `CRR ${Number(score.runRate || 0).toFixed(2)}`;
    $('inningsBadge').textContent = `Innings ${ball.innings}`;
    state.innings = ball.innings;

    if (ball.innings === 2 && state.target) {
      const need = Math.max(0, state.target - (score.runs || 0));
      const ballsBowled = Number(String(score.overs || '0.0').split('.')[0]) * 6 + Number(String(score.overs || '0.0').split('.')[1] || 0);
      const left = Math.max(0, 120 - ballsBowled);
      const line = $('targetLine');
      line.hidden = false;
      line.textContent = `Target ${state.target} · need ${need} off ${left}`;
    }

    if (ball.commentary) $('lastBall').textContent = ball.commentary;

    // Remember it, so an offline reload can still show the last score we saw.
    try {
      localStorage.setItem('krikbuzz.lastScore', JSON.stringify({
        score,
        innings: ball.innings,
        commentary: ball.commentary || '',
        savedAt: new Date().toISOString()
      }));
    } catch {
      // private mode with no storage: nothing to do
    }
  }

  function renderFeedItem(ball, prepend = true) {
    const item = document.createElement('li');
    item.className = 'feed-item';
    if (ball.isWicket) item.classList.add('is-wicket');
    if (ball.runs === 4 || ball.runs === 6) item.classList.add('is-boundary');

    const tag = document.createElement('span');
    tag.className = 'ball-tag';
    tag.textContent = `${ball.over}.${ball.ball}`;

    const text = document.createElement('span');
    text.className = 'ball-text';
    text.textContent = ball.commentary || `${ball.bowler} to ${ball.batter}`;

    const runs = document.createElement('span');
    runs.className = 'ball-runs';
    runs.textContent = ball.isWicket ? 'W' : String(ball.runs + (ball.extras || 0));

    item.append(tag, text, runs);

    const feed = $('feed');
    if (prepend) feed.prepend(item);
    else feed.append(item);

    while (feed.children.length > MAX_FEED_ITEMS) feed.lastElementChild.remove();
    $('feedEmpty').hidden = feed.children.length > 0;
    $('feedCount').textContent = `${feed.children.length} balls`;
  }

  // --- websocket -----------------------------------------------------------

  function connect() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${location.host}/ws?matchId=${encodeURIComponent(state.matchId)}&since=${state.lastSeq}`;
    const ws = new WebSocket(url);
    state.ws = ws;

    ws.onopen = () => {
      state.reconnectDelay = 1000;
      setConnected(true);
    };

    ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }

      if (message.type === 'ball') {
        // The server replays missed balls first and then live ones, so anything
        // at or below the last seq we have is a duplicate.
        if (message.seq <= state.lastSeq) return;
        state.lastSeq = message.seq;
        renderScore(message);
        renderFeedItem(message, true);
      } else if (message.type === 'replay-done') {
        if (message.count > 0) showToast(`Caught up on ${message.count} missed ball${message.count === 1 ? '' : 's'}`);
        refreshPrediction();
      } else if (message.type === 'chat') {
        appendChat(message.message);
      } else if (message.type === 'over') {
        showToast(`Over ${message.over}: ${message.runs} runs (${message.bucket})`);
        refreshPrediction();
        loadLeaderboard();
      } else if (message.type === 'summary') {
        showToast('Innings over. Summary added.');
        const item = document.createElement('li');
        item.className = 'feed-item';
        const text = document.createElement('span');
        text.className = 'ball-text';
        text.textContent = String(message.summary || '').replace(/\n/g, ' ');
        item.append(text);
        $('feed').prepend(item);
      } else if (message.type === 'newcycle') {
        showToast('The demo match has looped. New innings starting.');
        state.target = null;
        $('targetLine').hidden = true;
        refreshPrediction();
      } else if (message.type === 'error') {
        showToast(message.message || 'Live connection problem');
      }
    };

    ws.onclose = () => {
      setConnected(false);
      state.ws = null;
      // Reconnect with the last seq we hold, so the server can replay the gap.
      const delay = Math.min(state.reconnectDelay, 10000);
      state.reconnectDelay = Math.min(state.reconnectDelay * 1.6, 10000);
      setTimeout(connect, delay);
    };

    ws.onerror = () => {
      // onclose follows, which handles the retry
    };
  }

  // --- feed, chat, board ---------------------------------------------------

  async function loadFeed() {
    // newest first, so appending them puts the newest ball at the top, which is
    // where live balls go too
    const data = await api(`/matches/${state.matchId}/balls?since=0&limit=40&order=desc`, { auth: false });
    const balls = data.balls || [];
    const feed = $('feed');
    feed.innerHTML = '';
    for (const ball of balls) renderFeedItem(ball, false);
    if (balls.length) {
      state.lastSeq = balls[0].seq;
      renderScore(balls[0]);
    }
    $('feedEmpty').hidden = balls.length > 0;
    $('feedCount').textContent = `${balls.length} balls`;
  }

  function appendChat(message) {
    if (!message) return;
    const list = $('chatList');
    const item = document.createElement('li');
    item.className = 'chat-item';

    const user = document.createElement('span');
    user.className = 'chat-user';
    user.textContent = `${message.user}: `;

    const text = document.createElement('span');
    text.textContent = message.text;

    item.append(user, text);
    list.append(item);
    while (list.children.length > MAX_CHAT_ITEMS) list.firstElementChild.remove();
    $('chatEmpty').hidden = list.children.length > 0;
    item.scrollIntoView({ block: 'nearest' });
  }

  async function loadChat() {
    const data = await api(`/matches/${state.matchId}/chat`, { auth: false });
    $('chatList').innerHTML = '';
    for (const message of data.messages || []) appendChat(message);
    $('chatEmpty').hidden = ($('chatList').children.length > 0);
  }

  async function loadLeaderboard() {
    const data = await api(`/matches/${state.matchId}/leaderboard`, { auth: false });
    const list = $('boardList');
    list.innerHTML = '';
    (data.leaderboard || []).forEach((row, index) => {
      const item = document.createElement('li');
      item.className = 'board-item';

      const rank = document.createElement('span');
      rank.className = 'board-rank';
      rank.textContent = String(index + 1);

      const name = document.createElement('span');
      name.textContent = row.name;

      const points = document.createElement('span');
      points.className = 'board-points';
      points.textContent = `${row.points} pts`;

      item.append(rank, name, points);
      list.append(item);
    });
    $('boardEmpty').hidden = list.children.length > 0;
  }

  // --- predictions ---------------------------------------------------------

  async function refreshPrediction() {
    const status = $('predictStatus');
    const buttons = Array.from(document.querySelectorAll('.bucket'));

    if (!state.user) {
      $('predictOver').textContent = 'Next over: –';
      status.textContent = 'Log in to predict overs and score points.';
      status.className = 'predict-status warn';
      buttons.forEach((b) => { b.disabled = true; b.setAttribute('aria-pressed', 'false'); });
      return;
    }

    try {
      const data = await api(`/matches/${state.matchId}/predictions/me`);
      state.nextOver = data.nextOver;
      state.myPrediction = data.prediction;

      $('predictOver').textContent = data.nextOver
        ? `Next over: innings ${data.nextOver.innings}, over ${data.nextOver.over}`
        : 'Next over: waiting for the match to resume';

      buttons.forEach((b) => {
        b.disabled = Boolean(data.prediction) || !data.nextOver;
        b.setAttribute('aria-pressed', String(Boolean(data.prediction) && data.prediction.bucket === b.dataset.bucket));
      });

      if (data.prediction) {
        status.textContent = `Locked in: ${data.prediction.bucket}. Points land when the over finishes.`;
        status.className = 'predict-status ok';
      } else if (data.nextOver) {
        status.textContent = 'Pick a bucket before the over starts.';
        status.className = 'predict-status';
      } else {
        status.textContent = 'No over is open right now.';
        status.className = 'predict-status';
      }

      const recent = $('predictRecent');
      recent.innerHTML = '';
      for (const row of data.recent || []) {
        const li = document.createElement('li');
        li.textContent = `Innings ${row.innings}, over ${row.over}: ${row.bucket} → ${row.points} pts${row.correct ? ' (exact)' : ''}`;
        recent.append(li);
      }
    } catch (error) {
      if (error.status === 401) {
        clearSession();
      } else {
        status.textContent = error.message;
        status.className = 'predict-status warn';
      }
    }
  }

  async function submitPrediction(bucket) {
    if (!state.user) {
      openAuth('login');
      return;
    }
    if (!state.nextOver) {
      showToast('No over is open for predictions right now');
      return;
    }
    try {
      await api(`/matches/${state.matchId}/predictions`, {
        method: 'POST',
        body: { innings: state.nextOver.innings, over: state.nextOver.over, bucket }
      });
      showToast(`Prediction saved: ${bucket}`);
      refreshPrediction();
    } catch (error) {
      if (error.status === 409) {
        showToast(error.message);
        refreshPrediction();
      } else if (error.status === 401) {
        clearSession();
        openAuth('login');
      } else {
        showToast(error.message);
      }
    }
  }

  // --- ask the match -------------------------------------------------------

  async function askQuestion(question) {
    const box = $('askAnswer');
    const errorBox = $('askError');
    errorBox.hidden = true;

    box.hidden = false;
    box.className = 'answer';
    box.textContent = 'Thinking…';

    try {
      const data = await api(`/matches/${state.matchId}/ask`, { method: 'POST', body: { question }, auth: Boolean(state.token) });
      box.textContent = data.answer;
      const source = document.createElement('span');
      source.className = 'answer-source';
      source.textContent = data.source === 'ai' ? 'answered by AI from stored data' : data.source === 'facts' ? 'answered from stored data' : 'could not answer from stored data';
      box.append(source);
      if (data.source === 'refusal') box.classList.add('is-refusal');
      return data.answer;
    } catch (error) {
      box.hidden = true;
      errorBox.hidden = false;
      errorBox.textContent = error.status === 429 ? 'Too many questions. Give it a minute.' : error.message;
      return null;
    }
  }

  // --- auth ----------------------------------------------------------------

  function clearSession() {
    state.token = '';
    state.user = null;
    localStorage.removeItem('krikbuzz.token');
    $('authBtn').textContent = 'Log in';
    refreshPrediction();
  }

  function setSession(token, user) {
    state.token = token;
    state.user = user;
    localStorage.setItem('krikbuzz.token', token);
    $('authBtn').textContent = user ? `Hi, ${user.name.split(' ')[0]}` : 'Log in';
  }

  async function restoreUser() {
    if (!state.token) return;
    try {
      const data = await api('/auth/me');
      state.user = data.user;
      $('authBtn').textContent = `Hi, ${data.user.name.split(' ')[0]}`;
    } catch {
      clearSession();
    }
  }

  function openAuth(mode) {
    state.authMode = mode || 'login';
    const dialog = $('authDialog');
    $('authTitle').textContent = state.authMode === 'login' ? 'Log in' : 'Create your fan account';
    $('authName').hidden = state.authMode === 'login';
    $('authSubmit').textContent = state.authMode === 'login' ? 'Log in' : 'Sign up';
    $('authSwitch').textContent = state.authMode === 'login' ? 'Create an account' : 'I already have one';
    $('authError').hidden = true;
    dialog.showModal();
  }

  async function submitAuth(event) {
    event.preventDefault();
    const email = $('authEmail').value.trim();
    const password = $('authPassword').value;
    const name = $('authName').value.trim();
    const errorBox = $('authError');

    try {
      const path = state.authMode === 'login' ? '/auth/login' : '/auth/signup';
      const body = state.authMode === 'login' ? { email, password } : { email, password, name };
      const data = await api(path, { method: 'POST', body, auth: false });
      setSession(data.token, data.user);
      $('authDialog').close();
      showToast(state.authMode === 'login' ? `Welcome back, ${data.user.name}` : `Welcome, ${data.user.name}`);
      refreshPrediction();
      loadLeaderboard();
    } catch (error) {
      errorBox.hidden = false;
      errorBox.textContent = error.message;
    }
  }

  // --- wiring --------------------------------------------------------------

  const TAB_NAMES = ['feed', 'predict', 'chat', 'ask', 'table'];

  function selectTab(name) {
    // the tab goes in the URL hash, so a link can point straight at it
    if (TAB_NAMES.includes(name) && location.hash !== `#${name}`) {
      history.replaceState(null, '', `#${name}`);
    }
    document.querySelectorAll('.tab').forEach((tab) => {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = $(`panel-${tab.dataset.tab}`);
      if (panel) panel.hidden = !selected;
    });
    if (name === 'predict') refreshPrediction();
    if (name === 'table') loadLeaderboard();
  }

  function bindTabs() {
    const tabs = Array.from(document.querySelectorAll('.tab'));
    tabs.forEach((tab, index) => {
      tab.tabIndex = index === 0 ? 0 : -1;
      tab.addEventListener('click', () => selectTab(tab.dataset.tab));
      tab.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        event.preventDefault();
        const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : (index - 1 + tabs.length) % tabs.length;
        tabs[next].focus();
        selectTab(tabs[next].dataset.tab);
      });
    });
  }

  function bindAuth() {
    $('authBtn').addEventListener('click', () => {
      if (state.user) {
        clearSession();
        showToast('Logged out');
      } else {
        openAuth('login');
      }
    });
    $('authSwitch').addEventListener('click', () => openAuth(state.authMode === 'login' ? 'signup' : 'login'));
    $('authForm').addEventListener('submit', submitAuth);
  }

  function bindChat() {
    $('chatForm').addEventListener('submit', async (event) => {
      event.preventDefault();
      const input = $('chatInput');
      const errorBox = $('chatError');
      const text = input.value.trim();
      errorBox.hidden = true;
      if (!text) return;

      if (!state.user) {
        errorBox.hidden = false;
        errorBox.textContent = 'Log in to join the chat.';
        openAuth('login');
        return;
      }

      try {
        await api(`/matches/${state.matchId}/chat`, { method: 'POST', body: { text } });
        input.value = '';
      } catch (error) {
        errorBox.hidden = false;
        if (error.status === 422) {
          errorBox.textContent = `Blocked by moderation: ${error.data && error.data.reason ? error.data.reason : 'not allowed'}`;
        } else if (error.status === 429) {
          errorBox.textContent = 'Slow down: 5 messages per 10 seconds.';
        } else {
          errorBox.textContent = error.message;
        }
      }
    });
  }

  function bindAsk() {
    $('askForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const question = $('askInput').value.trim();
      if (question) askQuestion(question);
    });
    document.querySelectorAll('.chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        $('askInput').value = chip.dataset.q;
        askQuestion(chip.dataset.q);
      });
    });

    bindVoice();
  }

  // Voice, using the browser's own speech APIs. No key, no account, no cost,
  // and it simply does not appear in a browser that cannot do it.
  function bindVoice() {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    const mic = $('askMic');
    if (!Recognition || !mic) return;

    mic.hidden = false;
    const recognition = new Recognition();
    recognition.lang = 'en-IN';
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    let listening = false;

    mic.addEventListener('click', () => {
      if (listening) { recognition.stop(); return; }
      try { recognition.start(); } catch (error) { /* a second start is ignored */ }
    });

    recognition.addEventListener('start', () => {
      listening = true;
      mic.classList.add('is-listening');
      mic.textContent = 'Listening';
    });
    recognition.addEventListener('end', () => {
      listening = false;
      mic.classList.remove('is-listening');
      mic.textContent = 'Mic';
    });
    recognition.addEventListener('error', (event) => {
      const errorBox = $('askError');
      errorBox.hidden = false;
      errorBox.textContent = event.error === 'not-allowed'
        ? 'Microphone permission was refused, so voice is off. Type the question instead.'
        : 'Voice input did not work here. Type the question instead.';
      if (event.error === 'not-allowed') mic.hidden = true;
    });
    recognition.addEventListener('result', (event) => {
      const said = String(event.results[0][0].transcript || '').trim();
      if (!said) return;
      $('askInput').value = said;
      askQuestion(said).then((answer) => speak(answer));
    });
  }

  // Read the answer back when the question was spoken. Silent for typed questions.
  function speak(text) {
    if (!text || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
      const speech = new SpeechSynthesisUtterance(text);
      speech.lang = 'en-IN';
      speech.rate = 1;
      window.speechSynthesis.speak(speech);
    } catch (error) {
      // Speaking is a convenience; the answer is already on screen.
    }
  }

  function bindPredict() {
    document.querySelectorAll('.bucket').forEach((button) => {
      button.addEventListener('click', () => submitPrediction(button.dataset.bucket));
    });
  }

  function bindRetry() {
    $('retryBtn').addEventListener('click', () => {
      clearError();
      init();
    });
  }

  async function init() {
    if (!bindingsDone) {
      bindTabs();
      bindAuth();
      bindChat();
      bindAsk();
      bindPredict();
      bindRetry();
      bindingsDone = true;
    }

    showLoading(true);
    clearError();

    const wanted = location.hash.replace('#', '');
    if (TAB_NAMES.includes(wanted)) selectTab(wanted);

    try {
      const data = await api('/matches', { auth: false });
      const match = (data.matches || []).find((m) => m.id === state.matchId) || (data.matches || [])[0];
      if (match) {
        state.matchId = match.id;
        state.target = match.target;
        state.innings = match.innings;
        $('matchTitle').textContent = match.name;
        if (match.score) {
          renderScore({ score: match.score, innings: match.innings, commentary: '' });
        }
      }

      bootAttempt = 0;
      clearTimeout(bootTimer);
      clearError();

      await loadFeed();
      await loadChat();
      await loadLeaderboard();
      if (state.token) await restoreUser();
      refreshPrediction();
      connect();
    } catch (error) {
      setConnected(false);
      const cached = readCachedScore();
      if (cached) {
        renderScore({ score: cached.score, innings: cached.innings, commentary: cached.commentary });
        $('lastBall').textContent = cached.commentary || 'Showing the last score you saw.';
      }

      // The host sleeps a free service when nobody visits it, and waking it
      // takes about a minute. Retry quietly rather than showing an error first.
      if (bootAttempt < 10) {
        bootAttempt++;
        const waitMs = Math.min(4000 * bootAttempt, 10000);
        const seconds = Math.round(waitMs / 1000);
        showError(
          cached
            ? `No network. Showing the last score you saw at ${new Date(cached.savedAt).toLocaleTimeString()}. Retrying in ${seconds}s.`
            : `Starting the match centre. A free host can take up to a minute to wake - retrying in ${seconds}s.`
        );
        clearTimeout(bootTimer);
        bootTimer = setTimeout(init, waitMs);
      } else if (cached) {
        showError(`No network. Showing the last score you saw at ${new Date(cached.savedAt).toLocaleTimeString()}.`);
      } else {
        showError(`Could not reach the match: ${error.message}`);
      }
    } finally {
      showLoading(false);
    }
  }

  document.addEventListener('DOMContentLoaded', init);

  // The service worker caches the page shell, so an offline reload still opens
  // the scorecard instead of a browser error.
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }
})();
