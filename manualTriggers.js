const http = require('http');
const { URL } = require('url');
const {
  renderReviewLandingPage,
  renderReviewLandingEditor,
  localizeConfig,
} = require('./reviewLanding');
const { normalizeLanguage } = require('./reviewLanguage');
const reviewAuth = require('./reviewAuth');
const { renderFaqPage } = require('./faqPage');
const firmStore = require('./firmStore');
const reviewRequests = require('./reviewRequests');
const { renderAnalyticsPage } = require('./analyticsPage');
const { parseFirmForm, renderFirmsListPage, renderFirmEditorPage } = require('./firmsPage');
const { listWorkspaceUserNames } = require('./fetch_calls');
const quoSend = require('./quoSend');
const slackEvents = require('./slackEvents');
const quoWebhooks = require('./quoWebhooks');
const casepathReview = require('./casepathReview');

/**
 * @typedef {'daily' | 'weekly' | 'monthly' | 'missed' | 'review' | 'language' | 'marketing' | 'callstats' | 'handlers' | 'grading'} JobId
 */

const JOB_IDS = ['daily', 'weekly', 'monthly', 'missed', 'review', 'language', 'marketing', 'callstats', 'handlers', 'grading'];

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function parseFormBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(raw);
      const obj = {};
      for (const [k, v] of params) {
        if (Object.prototype.hasOwnProperty.call(obj, k)) {
          if (!Array.isArray(obj[k])) obj[k] = [obj[k]];
          obj[k].push(v);
        } else {
          obj[k] = v;
        }
      }
      resolve(obj);
    });
    req.on('error', reject);
  });
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

function redirectTo(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

/** Lightweight, privacy-preserving request metadata for a tracked event. */
function trackingMeta(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xff || req.socket?.remoteAddress || '';
  return {
    userAgent: req.headers['user-agent'] || '',
    ipHash: reviewRequests.hashIp(ip),
    referrer: req.headers['referer'] || req.headers['referrer'] || '',
  };
}

/** Public base URL for building client-facing links (branded domain preferred). */
function publicBaseUrl(req, firm) {
  const dom = firm && firm.review_domain ? String(firm.review_domain).trim() : '';
  if (dom) return `https://${dom.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
  const env = (process.env.REVIEW_PUBLIC_BASE_URL || '').trim();
  if (env) return env.replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${proto}://${host}`;
}

/** Review-platform action → the firm's configured URL key. */
const REVIEW_PLATFORM_URL_KEYS = {
  google: 'googleReviewUrl',
  facebook: 'facebookReviewUrl',
  apple: 'appleReviewUrl',
  yelp: 'yelpReviewUrl',
};

/** Real destination for a click route, from the firm's effective config. */
function clickDestination(action, cfg) {
  const urlKey = REVIEW_PLATFORM_URL_KEYS[action];
  if (urlKey) {
    const u = String(cfg[urlKey] || '').trim();
    return /^https?:\/\//i.test(u) ? u : '';
  }
  if (action === 'text') {
    const t = quoSend.toE164(cfg.textNumber);
    return t ? `sms:${t}` : '';
  }
  if (action === 'call') {
    const t = quoSend.toE164(cfg.callNumber);
    return t ? `tel:${t}` : '';
  }
  return '';
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildIndexHtml(message, email) {
  const msg = message ? `<p class="msg">${escapeHtml(message)}</p>` : '';
  const signedInLabel = email ? `Signed in as ${escapeHtml(email)}` : 'Signed in';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>Quo reports — manual trigger</title>
  <style>
    :root { font-family: system-ui, sans-serif; background: #0f1419; color: #e7ecf3; }
    body { max-width: 40rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    h1 { font-size: 1.25rem; font-weight: 600; }
    .card { background: #1a2332; border-radius: 10px; padding: 1.25rem; margin-top: 1rem; }
    label { display: block; font-size: 0.85rem; color: #9aa8bc; margin-bottom: 0.35rem; }
    input[type="password"], input[type="number"], select { width: 100%; box-sizing: border-box; padding: 0.5rem 0.65rem; border-radius: 6px; border: 1px solid #334155; background: #0f1419; color: inherit; }
    .field { margin-top: 0.85rem; }
    .row { display: flex; gap: 0.6rem; }
    .row > div { flex: 1; }
    .jobs { display: flex; flex-direction: column; gap: 0.6rem; margin-top: 1rem; }
    button { padding: 0.55rem 1rem; border-radius: 6px; border: none; font-size: 0.95rem; cursor: pointer; text-align: left; background: #2563eb; color: #fff; }
    button:hover { background: #1d4ed8; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.secondary { background: #334155; }
    button.secondary:hover { background: #475569; }
    .hint { font-size: 0.8rem; color: #7d8da3; margin-top: 1rem; }
    .msg { color: #fbbf24; font-size: 0.9rem; }
    #status { margin-top: 1rem; font-size: 0.9rem; white-space: pre-wrap; background: #0f1419; padding: 0.75rem; border-radius: 6px; border: 1px solid #334155; min-height: 2.5rem; }
    code { font-size: 0.85em; background: #0f1419; padding: 0.1em 0.35em; border-radius: 4px; }
  </style>
</head>
<body>
  <h1>Quo reports — manual trigger</h1>
  ${msg}
  <div class="card">
    <div class="field">
      <div class="row" style="align-items:center">
        <div style="font-size:.85rem;color:#9aa8bc">${signedInLabel}</div>
        <div style="flex:0 0 auto"><a href="/review/auth/logout" style="color:#60a5fa;font-size:.85rem">Log out</a></div>
      </div>
    </div>
    <div class="field">
      <label for="weekly-days">Sentiment time frame (trailing days)</label>
      <div class="row">
        <div>
          <select id="weekly-days">
            <option value="1">1 day</option>
            <option value="3">3 days</option>
            <option value="7" selected>7 days (default)</option>
            <option value="14">14 days</option>
            <option value="30">30 days</option>
            <option value="custom">Custom…</option>
          </select>
        </div>
        <div>
          <input type="number" id="weekly-days-custom" min="1" max="180" placeholder="Custom days (1–180)" style="display:none"/>
        </div>
      </div>
    </div>
    <div class="field">
      <label><input type="checkbox" id="weekly-only-latest"/> Only update <code>All Latest Sentiment</code> (skip email + Negative Sentiment + weekly upsert)</label>
    </div>
    <div class="jobs">
      <button type="button" data-job="daily">Run daily lead report + CSV</button>
      <button type="button" data-job="weekly">Run client sentiment (uses selected time frame · summaries + SMS)</button>
      <button type="button" data-job="monthly">Run monthly client newsletter ideas (30 days · summaries)</button>
      <div class="field">
        <label for="missed-window">Callback report window</label>
        <select id="missed-window">
          <option value="trailing" selected>Trailing 24 hours</option>
          <option value="scheduled">Last 7:00 AM window (previous day 7:00 AM – 7:00 AM)</option>
        </select>
      </div>
      <button type="button" data-job="missed">Run missed client call report (clients only · callbacks, missed/Sona, texts)</button>
      <button type="button" data-job="review">Run Review Intelligence (trailing 24h · Google review candidates → Slack)</button>
      <button type="button" data-job="language">Run Client Language Report (transcripts · EN/ES/both → Sheet + CSV)</button>
      <button type="button" data-job="marketing">Run Intake Marketing Insights (intake calls · targeting &amp; messaging → email + CSV)</button>
      <div class="field">
        <label for="callstats-slot">Call stats send</label>
        <select id="callstats-slot">
          <option value="morning">Morning — prior day (default 7:30 AM list)</option>
          <option value="midday">Midday — today so far (1:00 PM list)</option>
          <option value="afternoon">Afternoon — today so far (5:00 PM list)</option>
        </select>
      </div>
      <button type="button" data-job="callstats">Run Call Stats (uses the send selected above; Sat/Sun coverage uses the weekend list)</button>
      <div class="field">
        <label for="handlers-hours">Call handlers window</label>
        <select id="handlers-hours">
          <option value="24" selected>Past 24 hours</option>
          <option value="12">Past 12 hours</option>
          <option value="48">Past 48 hours</option>
          <option value="72">Past 72 hours</option>
        </select>
      </div>
      <button type="button" data-job="handlers">Run Call Handlers (every call + who handled it → email + CSV)</button>
      <button type="button" data-job="grading">Run Intake Call Grading (today so far · Leads + Intake · rubric scores → email)</button>
    </div>
    <p class="hint">Firms &amp; per-firm config: <a href="/review/firms" style="color:#60a5fa">/review/firms</a> · Review landing page: <a href="/review" style="color:#60a5fa">/review</a> · edit copy at <a href="/review/edit" style="color:#60a5fa">/review/edit</a> · what does this all do? <a href="/faq" style="color:#60a5fa">/faq</a></p>
    <p class="hint">Jobs run in the background so the browser does not time out. Only one job at a time.</p>
    <div id="status"></div>
  </div>
  <script>
(function () {
  var statusEl = document.getElementById('status');
  var pollTimer = null;

  function setStatus(t) { statusEl.textContent = t; }

  function clearPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }

  async function poll() {
    try {
      var r = await fetch('/api/status', { credentials: 'same-origin' });
      var j = await r.json();
      if (j.running) {
        setStatus('Running: ' + j.running + '…');
        return;
      }
      clearPoll();
      if (j.lastError) {
        setStatus('Failed: ' + j.lastError);
        return;
      }
      if (j.lastFinished) {
        setStatus('Finished: ' + j.lastFinished + (j.lastMessage ? ('\\n' + j.lastMessage) : ''));
        return;
      }
      setStatus('Idle.');
    } catch (e) {
      setStatus('Status error: ' + e.message);
    }
  }

  var daysSel = document.getElementById('weekly-days');
  var daysCustom = document.getElementById('weekly-days-custom');
  daysSel.addEventListener('change', function () {
    daysCustom.style.display = daysSel.value === 'custom' ? '' : 'none';
  });

  function selectedDays() {
    if (daysSel.value === 'custom') {
      var n = parseInt(daysCustom.value, 10);
      if (!isFinite(n) || n < 1) return null;
      return Math.min(180, n);
    }
    return parseInt(daysSel.value, 10);
  }

  async function runJob(job) {
    var options = {};
    if (job === 'weekly') {
      var days = selectedDays();
      if (!days) { setStatus('Enter a custom day count (1–180).'); return; }
      options.days = days;
      options.onlyLatest = document.getElementById('weekly-only-latest').checked;
    }
    if (job === 'callstats') {
      options.slot = document.getElementById('callstats-slot').value || 'morning';
    }
    if (job === 'handlers') {
      options.hours = parseInt(document.getElementById('handlers-hours').value, 10) || 24;
    }
    if (job === 'missed') {
      options.window = document.getElementById('missed-window').value || 'trailing';
    }
    clearPoll();
    setStatus('Starting…');
    try {
      var r = await fetch('/api/trigger', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ job: job, options: options }),
      });
      if (r.status === 401) { setStatus('Your session expired — reload and sign in again.'); return; }
      var j = await r.json().catch(function () { return {}; });
      if (r.status === 409) { setStatus(j.error || 'A job is already running.'); return; }
      if (r.status === 401) { setStatus(j.error || 'Invalid token.'); return; }
      if (r.status === 503) { setStatus(j.error || 'Trigger UI disabled.'); return; }
      if (!r.ok) { setStatus('Error: ' + (j.error || r.status)); return; }
      setStatus('Accepted — running ' + job + '…');
      pollTimer = setInterval(poll, 2000);
      poll();
    } catch (e) {
      setStatus('Request failed: ' + e.message);
    }
  }

  document.querySelectorAll('button[data-job]').forEach(function (btn) {
    btn.addEventListener('click', function () { runJob(btn.getAttribute('data-job')); });
  });
})();
  </script>
</body>
</html>`;
}

/** Simple locked page shown when Google sign-in isn't configured yet. */
function buildLockedHtml(what) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/><meta name="robots" content="noindex"/>
<title>Locked</title><style>:root{font-family:system-ui,sans-serif}body{background:#0f1419;color:#e7ecf3;display:flex;min-height:100vh;margin:0;align-items:center;justify-content:center;padding:1rem}.card{background:#1a2332;border-radius:12px;padding:1.6rem;max-width:26rem}code{background:#0f1419;padding:.1em .35em;border-radius:4px;font-size:.85em}</style></head>
<body><div class="card"><h2 style="margin-top:0">${escapeHtml(what)} is locked</h2>
<p>Google sign-in isn’t configured yet. Set <code>GOOGLE_OAUTH_CLIENT_ID</code>, <code>GOOGLE_OAUTH_CLIENT_SECRET</code>, and <code>REVIEW_ADMIN_EMAILS</code> (and/or <code>REVIEW_ADMIN_DOMAIN</code>) to enable access.</p>
<p style="color:#7d8da3;font-size:.85rem">The public review page <a href="/review" style="color:#60a5fa">/review</a> and <code>/health</code> stay open. Scheduled jobs keep running regardless.</p></div></body></html>`;
}

/**
 * @param {object} opts
 * @param {number} opts.port
 * @param {{ daily: (options?: object) => Promise<unknown>, weekly: (options?: { days?: number, onlyLatest?: boolean }) => Promise<unknown>, monthly: (options?: object) => Promise<unknown>, missed: (options?: object) => Promise<unknown>, review: (options?: object) => Promise<unknown> }} opts.runners
 */
function startManualTriggerServer(opts) {
  const { port, runners } = opts;

  const state = {
    /** @type {JobId | null} */
    running: null,
    /** @type {JobId | null} */
    lastFinished: null,
    lastMessage: '',
    lastError: '',
    startedAt: null,
    finishedAt: null,
  };

  async function runInBackground(job, options) {
    state.running = job;
    state.lastError = '';
    state.lastMessage = '';
    state.lastFinished = null;
    state.startedAt = new Date().toISOString();
    const fn = runners[job];
    try {
      const result = await fn(options || {});
      state.lastFinished = job;
      state.finishedAt = new Date().toISOString();
      if (result && typeof result === 'object' && result.csvFilename) {
        state.lastMessage = 'CSV: ' + result.csvFilename;
      } else {
        state.lastMessage = 'OK';
      }
    } catch (err) {
      state.lastError = err.message || String(err);
      state.finishedAt = new Date().toISOString();
      console.error(`[manual trigger] ${job} failed:`, err);
    } finally {
      state.running = null;
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname.replace(/\/$/, '') || '/';

    try {
      if (req.method === 'GET' && path === '/health') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ok');
        return;
      }

      // Quo call/message ledger — signature-verified, no session.
      if (req.method === 'POST' && path === '/webhooks/quo') {
        const raw = await readRawBody(req);
        const result = await quoWebhooks.handleRawDelivery(raw, req.headers);
        sendJson(res, result.status, result.body);
        return;
      }

      // Slack Events API — approval-to-send (signature-verified, no session).
      if (req.method === 'POST' && path === '/slack/events') {
        const raw = await readRawBody(req);
        if (!slackEvents.isEnabled()) {
          sendJson(res, 200, { ok: true }); // ack so Slack doesn't retry
          return;
        }
        if (!slackEvents.verifySignature(raw, req.headers['x-slack-request-timestamp'], req.headers['x-slack-signature'])) {
          sendJson(res, 401, { error: 'bad signature' });
          return;
        }
        let body;
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          sendJson(res, 400, { error: 'bad json' });
          return;
        }
        const result = slackEvents.handleBody(body);
        sendJson(res, 200, result.challenge ? { challenge: result.challenge } : { ok: true });
        return;
      }

      // Slack Interactivity — review-card buttons (block_actions). Same signature
      // gate as events; body is form-encoded with a `payload` JSON field. ACK fast,
      // then send in the background so we stay within Slack's 3s window.
      if (req.method === 'POST' && path === '/slack/interactivity') {
        const raw = await readRawBody(req);
        if (!slackEvents.isEnabled()) {
          sendJson(res, 200, { ok: true });
          return;
        }
        if (!slackEvents.verifySignature(raw, req.headers['x-slack-request-timestamp'], req.headers['x-slack-signature'])) {
          sendJson(res, 401, { error: 'bad signature' });
          return;
        }
        let payload;
        try {
          payload = JSON.parse(new URLSearchParams(raw).get('payload') || '{}');
        } catch {
          sendJson(res, 400, { error: 'bad payload' });
          return;
        }
        sendJson(res, 200, { ok: true });
        setImmediate(() =>
          slackEvents.handleInteraction(payload).catch((e) => console.warn('[slack interactivity]', e.message))
        );
        return;
      }

      // FAQ / overview of everything this server does — gated like the dashboard.
      if (req.method === 'GET' && (path === '/faq' || path === '/about')) {
        if (!reviewAuth.isAuthEnabled()) {
          sendHtml(res, 200, buildLockedHtml('The FAQ'));
          return;
        }
        if (!reviewAuth.getSession(req)) {
          reviewAuth.sendGate(res, reviewAuth.renderAuthGate, req, 200, '', path);
          return;
        }
        sendHtml(res, 200, renderFaqPage());
        return;
      }

      // Public, branded review landing page (mobile-first). No auth.
      // Resolves firm branding by Host (custom domain), personalizes via ?name=.
      // Public: reports which firm the incoming Host resolves to. Used by the
      // firm editor's "Check domain" button to confirm a branded domain points
      // here and maps to the right firm. CORS-open (returns only public info).
      if (req.method === 'GET' && path === '/review/domain-info') {
        const firm = await firmStore.getFirmByHost(req.headers.host);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({
          ok: true,
          app: 'quo-review',
          host: String(req.headers.host || ''),
          firmId: (firm && firm.id) || '',
          firmName: (firm && firm.firm_name) || '',
        }));
        return;
      }

      if (req.method === 'GET' && path === '/review') {
        const firstName =
          url.searchParams.get('name') ||
          url.searchParams.get('first') ||
          url.searchParams.get('client_first_name') ||
          url.searchParams.get('fn') ||
          '';
        const firm = await firmStore.getFirmByHost(req.headers.host);
        const cfg = firmStore.landingConfigForFirm(firm);
        // ?lang=es previews the Spanish version (no client is attached to this page).
        const language = normalizeLanguage(url.searchParams.get('lang')) || 'en';
        sendHtml(res, 200, renderReviewLandingPage(cfg, { firstName, language }));
        return;
      }

      // Public trackable review link:  /r/:token  (and click routes below).
      // No case number or client name in the URL — only the opaque token.
      const rMatch = path.match(/^\/r\/([A-Za-z0-9_-]{4,64})(?:\/(google|facebook|apple|yelp|text|call))?$/);
      if (req.method === 'GET' && rMatch) {
        const token = rMatch[1];
        const action = rMatch[2];
        const meta = trackingMeta(req);
        try {
          if (!action) {
            // Page view: render personalized page, record page_opened.
            const request = await reviewRequests.getByToken(token);
            const firm = request
              ? (await firmStore.getFirmById(request.firm_id)) || (await firmStore.getFirmByHost(req.headers.host))
              : await firmStore.getFirmByHost(req.headers.host);
            const cfg = firmStore.landingConfigForFirm(firm);
            // ?lang=es|en overrides (handy for staff previewing a link).
            const langOverride = normalizeLanguage(url.searchParams.get('lang'));
            if (request) {
              reviewRequests.recordEvent(token, 'page_opened', meta).catch(() => {});
              // The client's primary language (same one the text message used).
              const language = langOverride || (await reviewRequests.ensureLanguage(request));
              sendHtml(res, 200, renderReviewLandingPage(cfg, {
                trackingBase: `/r/${token}`,
                firstName: request.client_first_name || '',
                language,
              }));
            } else {
              // Invalid/unknown token → default, non-personalized page. No error shown.
              sendHtml(res, 200, renderReviewLandingPage(cfg, { language: langOverride || 'en' }));
            }
            return;
          }

          // Click route: record then redirect to the real destination.
          // Review-platform actions (google/facebook/apple/yelp) → <platform>_clicked.
          const eventType = REVIEW_PLATFORM_URL_KEYS[action]
            ? `${action}_clicked`
            : action === 'text' ? 'text_clicked' : 'call_clicked';
          const request = await reviewRequests.recordEvent(token, eventType, meta).catch(() => null);
          const firm = request
            ? (await firmStore.getFirmById(request.firm_id)) || (await firmStore.getDefaultFirm())
            : await firmStore.getFirmByHost(req.headers.host);
          const cfg = firmStore.landingConfigForFirm(firm);
          const dest = clickDestination(action, cfg);
          redirectTo(res, dest || '/review');
          return;
        } catch {
          // Never surface internal errors to the client.
          redirectTo(res, '/review');
          return;
        }
      }

      // Google sign-in flow for the editor (only meaningful when auth is enabled).
      const authOn = reviewAuth.isAuthEnabled();

      if (req.method === 'GET' && path === '/review/auth/login') {
        if (!authOn) return redirectTo(res, '/review/edit');
        reviewAuth.startLogin(req, res, url.searchParams.get('next'));
        return;
      }
      if (req.method === 'GET' && path === '/review/auth/callback') {
        if (!authOn) return redirectTo(res, '/review/edit');
        await reviewAuth.handleCallback(req, res, url, reviewAuth.renderAuthGate);
        return;
      }
      if (req.method === 'GET' && path === '/review/auth/logout') {
        reviewAuth.handleLogout(req, res);
        return;
      }

      // Editor to change the landing-page copy without code — gated by Google sign-in.
      if (req.method === 'GET' && path === '/review/edit') {
        if (!authOn) {
          sendHtml(res, 200, buildLockedHtml('The review editor'));
          return;
        }
        const session = reviewAuth.getSession(req);
        if (!session) {
          reviewAuth.sendGate(res, reviewAuth.renderAuthGate, req, 200, '', '/review/edit');
          return;
        }
        const firms = await firmStore.loadFirms();
        const requested = url.searchParams.get('firm') || '';
        const firm = (requested && await firmStore.getFirmById(requested)) || await firmStore.getDefaultFirm();
        const cfg = firmStore.landingConfigForFirm(firm);
        sendHtml(res, 200, renderReviewLandingEditor('', {
          authMode: 'google', email: session.email, config: cfg, firms, firmId: firm.id,
        }));
        return;
      }

      if (req.method === 'POST' && path === '/review/edit') {
        if (!authOn) {
          sendHtml(res, 503, buildLockedHtml('Saving'));
          return;
        }
        const session = reviewAuth.getSession(req);
        if (!session) {
          reviewAuth.sendGate(res, reviewAuth.renderAuthGate, req, 401, 'Your session expired — sign in again.', '/review/edit');
          return;
        }
        let form;
        try {
          form = await parseFormBody(req);
        } catch {
          sendHtml(res, 400, renderReviewLandingEditor('Could not read form.', { authMode: 'google', email: session.email }));
          return;
        }
        const { token: _t, firmId: postedFirmId, ...patch } = form; // unknown keys ignored downstream
        const targetId = String(postedFirmId || '').trim() || firmStore.DEFAULT_FIRM_ID;
        const result = await firmStore.saveFirmPageSettings(targetId, patch);
        const firms = await firmStore.loadFirms();
        const firm = (await firmStore.getFirmById(targetId)) || await firmStore.getDefaultFirm();
        const cfg = firmStore.landingConfigForFirm(firm);
        const okMsg = result.storage === 'file'
          ? 'Saved to local file (set DATABASE_URL or a review sheet to persist across redeploys). View it at /review.'
          : `Saved “${firm.firm_name || firm.id}” to ${result.storage} (persists across redeploys). View it at /review.`;
        sendHtml(
          res,
          result.ok ? 200 : 500,
          renderReviewLandingEditor(
            result.ok ? okMsg : `Save failed: ${result.error || 'unknown error'}`,
            { authMode: 'google', email: session.email, config: cfg, firms, firmId: firm.id }
          )
        );
        return;
      }

      // ── Firm management (per-firm reporting config) — Google-gated ──────────
      if (req.method === 'GET' && path === '/review/firms') {
        if (!authOn) { sendHtml(res, 200, buildLockedHtml('Firm management')); return; }
        const session = reviewAuth.getSession(req);
        if (!session) { reviewAuth.sendGate(res, reviewAuth.renderAuthGate, req, 200, '', '/review/firms'); return; }
        const firms = await firmStore.loadFirms();
        sendHtml(res, 200, renderFirmsListPage(firms, {
          email: session.email,
          dbEnabled: firmStore.canManageFirms(),
        }));
        return;
      }

      if (req.method === 'GET' && path === '/review/firms/edit') {
        if (!authOn) { sendHtml(res, 200, buildLockedHtml('Firm editor')); return; }
        const session = reviewAuth.getSession(req);
        if (!session) { reviewAuth.sendGate(res, reviewAuth.renderAuthGate, req, 200, '', '/review/firms'); return; }
        const id = url.searchParams.get('id') || 'new';
        const firm = id && id !== 'new' ? await firmStore.getFirmById(id) : null;
        if (id !== 'new' && !firm) {
          sendHtml(res, 404, renderFirmsListPage(await firmStore.loadFirms(), {
            email: session.email, message: `Firm "${id}" not found.`, isError: true, dbEnabled: firmStore.canManageFirms(),
          }));
          return;
        }
        let workspaceUsers = [];
        let usersError = '';
        const apiKey = (firm && firm.quo_api_key) || process.env.QUO_API_KEY;
        if (apiKey) {
          try {
            workspaceUsers = await listWorkspaceUserNames(apiKey);
          } catch (err) {
            usersError = err.message || 'could not list Quo users';
          }
        } else {
          usersError = 'no Quo API key on this firm';
        }
        sendHtml(res, 200, renderFirmEditorPage(firm, { email: session.email, workspaceUsers, usersError }));
        return;
      }

      if (req.method === 'POST' && path === '/review/firms/save') {
        if (!authOn) { sendJson(res, 503, { error: 'Locked.' }); return; }
        const session = reviewAuth.getSession(req);
        if (!session) { sendJson(res, 401, { error: 'Sign in required.' }); return; }
        let form;
        try { form = await parseFormBody(req); } catch { sendJson(res, 400, { error: 'Bad form.' }); return; }
        const id = String(form.id || '').trim();
        const patch = parseFirmForm(form);
        const result = id
          ? await firmStore.saveFirm(id, patch)
          : await firmStore.createFirm(patch);
        const firms = await firmStore.loadFirms();
        const msg = result.ok
          ? `Saved firm "${patch.firm_name || result.id || id}".`
          : `Save failed: ${result.error || 'unknown error'}`;
        sendHtml(res, result.ok ? 200 : 500, renderFirmsListPage(firms, {
          email: session.email, message: msg, isError: !result.ok, dbEnabled: firmStore.canManageFirms(),
        }));
        return;
      }

      if (req.method === 'POST' && path === '/review/firms/delete') {
        if (!authOn) { sendJson(res, 503, { error: 'Locked.' }); return; }
        const session = reviewAuth.getSession(req);
        if (!session) { sendJson(res, 401, { error: 'Sign in required.' }); return; }
        let form;
        try { form = await parseFormBody(req); } catch { sendJson(res, 400, { error: 'Bad form.' }); return; }
        const result = await firmStore.deleteFirm(String(form.id || '').trim());
        if (!result.ok) { sendJson(res, 400, { error: result.error || 'Delete failed.' }); return; }
        sendJson(res, 200, { ok: true });
        return;
      }

      // Verify a firm's branded domain: fetch https://<domain>/review/domain-info
      // and confirm it reaches this app and maps to the expected firm.
      if (req.method === 'POST' && path === '/review/firms/check-domain') {
        if (!authOn) { sendJson(res, 503, { error: 'Locked.' }); return; }
        const session = reviewAuth.getSession(req);
        if (!session) { sendJson(res, 401, { error: 'Sign in required.' }); return; }
        let form;
        try { form = await parseFormBody(req); } catch { sendJson(res, 400, { error: 'Bad form.' }); return; }
        const domain = String(form.domain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
        const firmId = String(form.id || '').trim();
        if (!domain) { sendJson(res, 400, { error: 'No domain to check — enter a branded review domain first.' }); return; }
        const target = `https://${domain}/review/domain-info`;
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 8000);
          let r;
          try {
            r = await fetch(target, { signal: ctrl.signal, redirect: 'follow' });
          } finally {
            clearTimeout(timer);
          }
          const body = await r.json().catch(() => null);
          if (!r.ok || !body || body.app !== 'quo-review') {
            sendJson(res, 200, { reachable: true, ok: false, status: r.status, note: 'Reached a server, but it is not this review app — check the domain’s target.' });
            return;
          }
          const matches = Boolean(firmId) && body.firmId === firmId;
          sendJson(res, 200, { reachable: true, ok: true, matches, resolvedFirmId: body.firmId, resolvedFirmName: body.firmName });
        } catch (err) {
          const msg = err && err.name === 'AbortError' ? 'timed out (no response in 8s)' : (err && err.message) || 'unreachable';
          sendJson(res, 200, { reachable: false, ok: false, error: msg });
        }
        return;
      }

      // Review-link analytics dashboard — gated by the same Google sign-in.
      if (req.method === 'GET' && path === '/review/analytics') {
        if (!authOn) {
          sendHtml(res, 200, buildLockedHtml('Review analytics'));
          return;
        }
        if (!reviewAuth.getSession(req)) {
          reviewAuth.sendGate(res, reviewAuth.renderAuthGate, req, 200, '', '/review/analytics');
          return;
        }
        const firm = await firmStore.getDefaultFirm();
        const cfg = firmStore.landingConfigForFirm(firm);
        const [stats, requests] = await Promise.all([
          reviewRequests.aggregate(),
          reviewRequests.listRequests(),
        ]);
        sendHtml(res, 200, renderAnalyticsPage({
          stats,
          requests,
          publicBase: publicBaseUrl(req, firm),
          configured: reviewRequests.isConfigured(),
          sendConfigured: quoSend.isConfigured(),
          smsTemplate: cfg.smsTemplate || '',
        }));
        return;
      }

      // Manually send a review link by SMS (staff-approved send).
      if (req.method === 'POST' && path === '/review/analytics/send') {
        if (!authOn || !reviewAuth.getSession(req)) {
          sendJson(res, authOn ? 401 : 503, { error: authOn ? 'Sign in required.' : 'Locked.' });
          return;
        }
        let form;
        try {
          form = await parseFormBody(req);
        } catch {
          sendJson(res, 400, { error: 'Bad form.' });
          return;
        }
        try {
          const requests = await reviewRequests.listRequests();
          const reqRec = requests.find((r) => r.id === form.id || r.token === form.id);
          if (!reqRec) {
            sendJson(res, 404, { error: 'Request not found.' });
            return;
          }
          if (reqRec.status === 'cancelled') {
            sendJson(res, 409, { error: 'This request was cancelled and can’t be sent.' });
            return;
          }
          const firm = (await firmStore.getFirmById(reqRec.firm_id)) || (await firmStore.getDefaultFirm());
          const fctx = firmStore.reportConfigForFirm(firm);
          if (!quoSend.isConfigured({ apiKey: fctx.quoApiKey, from: fctx.quoSendFrom })) {
            sendJson(res, 503, { error: 'Quo send not configured for this firm (Quo API key + send-from line).' });
            return;
          }
          const cfg = firmStore.landingConfigForFirm(firm);
          const link = `${publicBaseUrl(req, firm)}/r/${reqRec.token}`;
          // Text the client in their primary language (Spanish or English).
          const language = await reviewRequests.ensureLanguage(reqRec);
          const text = quoSend.buildReviewSmsText({
            firstName: reqRec.client_first_name,
            firmName: firm.firm_name,
            link,
            language,
            template: localizeConfig(cfg, language).smsTemplate,
          });
          await quoSend.sendSms({ to: reqRec.client_phone, content: text, apiKey: fctx.quoApiKey, from: fctx.quoSendFrom });
          await reviewRequests.markSent(reqRec.id);
          sendJson(res, 200, { ok: true, sentTo: reqRec.client_phone, link });
        } catch (err) {
          sendJson(res, 502, { error: err.message });
        }
        return;
      }

      // Cancel an open (un-sent) review request so it can no longer be
      // triggered — from the dashboard Send button or a Slack approval.
      if (req.method === 'POST' && path === '/review/analytics/cancel') {
        if (!authOn || !reviewAuth.getSession(req)) {
          sendJson(res, authOn ? 401 : 503, { error: authOn ? 'Sign in required.' : 'Locked.' });
          return;
        }
        let form;
        try {
          form = await parseFormBody(req);
        } catch {
          sendJson(res, 400, { error: 'Bad form.' });
          return;
        }
        try {
          const cancelled = await reviewRequests.cancelRequest(form.id);
          if (!cancelled) {
            sendJson(res, 409, { error: 'Could not cancel — already sent, already cancelled, or not found.' });
            return;
          }
          sendJson(res, 200, { ok: true, id: cancelled.id, status: cancelled.status });
        } catch (err) {
          sendJson(res, 502, { error: err.message });
        }
        return;
      }

      // One-off / test SMS: staff provide a number + message; we just send it.
      if (req.method === 'POST' && path === '/review/send-oneoff') {
        if (!authOn || !reviewAuth.getSession(req)) {
          sendJson(res, authOn ? 401 : 503, { error: authOn ? 'Sign in required.' : 'Locked.' });
          return;
        }
        let form;
        try {
          form = await parseFormBody(req);
        } catch {
          sendJson(res, 400, { error: 'Bad form.' });
          return;
        }
        const to = String(form.to || '').trim();
        const message = String(form.message || '').trim();
        // Optional firmId picks which firm's Quo line to send the test from.
        const oneOffFirm = form.firmId
          ? (await firmStore.getFirmById(form.firmId)) || (await firmStore.getDefaultFirm())
          : await firmStore.getDefaultFirm();
        const oneOffCtx = firmStore.reportConfigForFirm(oneOffFirm);
        if (!quoSend.isConfigured({ apiKey: oneOffCtx.quoApiKey, from: oneOffCtx.quoSendFrom })) {
          sendJson(res, 503, { error: 'Quo send not configured for this firm (Quo API key + send-from line).' });
          return;
        }
        if (!quoSend.toE164(to)) {
          sendJson(res, 400, { error: `Invalid phone number: "${to}"` });
          return;
        }
        if (!message) {
          sendJson(res, 400, { error: 'Message is empty.' });
          return;
        }
        try {
          // Resolve template tokens so a one-off doubles as a true preview of a
          // real review text. {link} points at a demo review page (any unknown
          // token renders the default landing page), using the branded base URL
          // when configured and falling back to the request host otherwise.
          const previewLink = `${publicBaseUrl(req, oneOffFirm)}/r/preview`;
          const content = message
            .replace(/\{first\}/g, 'there')
            .replace(/\{firm\}/g, (oneOffFirm.firm_name || 'our firm').trim())
            .replace(/\{link\}/g, previewLink);
          const r = await quoSend.sendSms({ to, content, apiKey: oneOffCtx.quoApiKey, from: oneOffCtx.quoSendFrom });
          sendJson(res, 200, { ok: true, sentTo: quoSend.toE164(to), id: r.id });
        } catch (err) {
          sendJson(res, 502, { error: err.message });
        }
        return;
      }

      // Manual-trigger dashboard — gated by the same Google sign-in.
      if (req.method === 'GET' && path === '/') {
        // On a firm's branded review domain, "/" serves that firm's public review
        // page — not the Google-gated admin dashboard (which lives on the app's
        // own domain). Admin routes stay gated regardless of host.
        const brandedFirm = await firmStore.matchFirmByHost(req.headers.host);
        if (brandedFirm) {
          const cfg = firmStore.landingConfigForFirm(brandedFirm);
          sendHtml(res, 200, renderReviewLandingPage(cfg, {}));
          return;
        }
        if (!authOn) {
          sendHtml(res, 200, buildLockedHtml('The manual-trigger dashboard'));
          return;
        }
        const session = reviewAuth.getSession(req);
        if (!session) {
          reviewAuth.sendGate(res, reviewAuth.renderAuthGate, req, 200, '', '/');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(buildIndexHtml('', session.email));
        return;
      }

      if (req.method === 'GET' && path === '/api/status') {
        if (!authOn || !reviewAuth.getSession(req)) {
          sendJson(res, authOn ? 401 : 503, { error: authOn ? 'Sign in required.' : 'Google sign-in not configured.' });
          return;
        }
        sendJson(res, 200, {
          running: state.running,
          lastFinished: state.lastFinished,
          lastMessage: state.lastMessage,
          lastError: state.lastError,
          startedAt: state.startedAt,
          finishedAt: state.finishedAt,
        });
        return;
      }

      // CasePath 5★ ratings → mint review link + Slack approve card (no auto-send).
      if (req.method === 'POST' && path === '/api/casepath-five-star') {
        if (!casepathReview.secretMatches(req.headers.authorization)) {
          sendJson(res, 401, { error: 'Unauthorized.' });
          return;
        }
        let body;
        try {
          body = await parseJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        try {
          const result = await casepathReview.queueCasePathFiveStarReview({
            caseNumber: body.caseNumber || body.case_number,
            clientName: body.clientName || body.client_name,
            clientPhone: body.clientPhone || body.client_phone || body.phone,
            pagePath: body.pagePath || body.page_path,
            pageLabel: body.pageLabel || body.page_label,
            stars: body.stars,
            // Optional hint (e.g. the language the client viewed CasePath in); Case Tracker wins when set.
            language: body.language || body.lang,
          });
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          console.warn('casepath-five-star', err.message);
          sendJson(res, 500, { ok: false, error: 'queue_failed' });
        }
        return;
      }

      if (req.method === 'POST' && path === '/api/trigger') {
        if (!authOn) {
          sendJson(res, 503, { error: 'Google sign-in not configured; manual triggers are disabled.' });
          return;
        }
        if (!reviewAuth.getSession(req)) {
          sendJson(res, 401, { error: 'Sign in required.' });
          return;
        }
        let body;
        try {
          body = await parseJsonBody(req);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON body' });
          return;
        }
        const job = body.job;
        const rawOptions = body.options && typeof body.options === 'object' ? body.options : {};
        if (!JOB_IDS.includes(job)) {
          sendJson(res, 400, { error: `job must be one of: ${JOB_IDS.join(', ')}` });
          return;
        }
        if (state.running) {
          sendJson(res, 409, { error: `Already running: ${state.running}` });
          return;
        }
        const options = {};
        // Optional: scope a manual run to a single firm (else all active firms).
        if (rawOptions.firmId && String(rawOptions.firmId).trim()) {
          options.firmId = String(rawOptions.firmId).trim();
        }
        if (job === 'weekly') {
          const days = parseInt(rawOptions.days, 10);
          if (!Number.isFinite(days) || days < 1 || days > 180) {
            sendJson(res, 400, { error: 'options.days must be an integer between 1 and 180' });
            return;
          }
          options.days = days;
          options.onlyLatest = Boolean(rawOptions.onlyLatest);
        }
        if (job === 'callstats') {
          const slot = String(rawOptions.slot || 'morning').trim().toLowerCase();
          if (!['morning', 'midday', 'afternoon'].includes(slot)) {
            sendJson(res, 400, { error: 'options.slot must be morning, midday, or afternoon' });
            return;
          }
          options.slot = slot;
        }
        if (job === 'missed') {
          const windowName = String(rawOptions.window || 'trailing').trim().toLowerCase();
          if (!['trailing', 'scheduled'].includes(windowName)) {
            sendJson(res, 400, { error: 'options.window must be trailing or scheduled' });
            return;
          }
          options.window = windowName;
          if (rawOptions.from || rawOptions.to) {
            const from = String(rawOptions.from || '').trim();
            const to = String(rawOptions.to || '').trim();
            if (!from || !to) {
              sendJson(res, 400, { error: 'options.from and options.to are both required' });
              return;
            }
            options.from = from;
            options.to = to;
          }
        }
        if (job === 'handlers') {
          const hours = parseInt(rawOptions.hours, 10);
          if (!Number.isFinite(hours) || hours < 1 || hours > 168) {
            sendJson(res, 400, { error: 'options.hours must be an integer between 1 and 168' });
            return;
          }
          options.hours = hours;
        }
        setImmediate(() => {
          runInBackground(job, options).catch((e) => console.error('[manual trigger] unhandled', e));
        });
        sendJson(res, 202, { accepted: true, job, options });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      console.error('[manualTriggers]', err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Server error');
    }
  });

  server.listen(port, () => {
    const authOn = reviewAuth.isAuthEnabled();
    console.log(
      `\nManual trigger UI: http://127.0.0.1:${port}/  (auth: ${
        authOn ? 'Google sign-in' : `LOCKED — ${reviewAuth.authDisabledReason()}`
      })`
    );
    console.log(`Review page: http://127.0.0.1:${port}/review  (public)`);
    console.log(`Health check: http://127.0.0.1:${port}/health`);
    const hookUrl = quoWebhooks.publicWebhookUrl() || `http://127.0.0.1:${port}/webhooks/quo`;
    console.log(`Quo webhook: ${hookUrl}\n`);
    quoWebhooks.ensureRegistered(process.env.QUO_API_KEY).catch((err) => {
      console.warn('[quo webhook] subscribe failed:', err.message);
    });
  });

  return server;
}

module.exports = { startManualTriggerServer };
