/**
 * Firm management admin UI — list + editor for per-firm reporting config.
 *
 * Each firm carries its own Quo API key, phone lines, report recipients, Slack
 * channels, and Google Sheet IDs; the scheduled jobs run once per active firm
 * using this config (see firmStore.reportConfigForFirm + report.runForAllFirms).
 * Secrets (Quo key, Slack token) are write-only in the form: they render masked
 * and a blank submission preserves the stored value.
 *
 * Rendering is self-contained (no external assets) so it drops into the same
 * Google-gated admin server as the review editor.
 */

const firmStore = require('./firmStore');

const SECRET_KEYS = new Set(['quo_api_key', 'slack_bot_token']);
const BOOL_KEYS = new Set(['active']);
const USER_PICK_KEYS = new Set(['stats_include_users', 'stats_weekend_include_users']);

/**
 * Editor schema. `type`: text | secret | bool | textarea. DB column names are
 * the field keys, so a parsed form maps straight onto a firm-row patch.
 */
const FIRM_FIELDS = [
  { key: 'firm_name', label: 'Firm name', type: 'text', group: 'Firm', placeholder: 'Ramos James Law, PLLC' },
  { key: 'active', label: 'Active (included in scheduled jobs)', type: 'bool', group: 'Firm' },

  { key: 'quo_api_key', label: 'Quo / OpenPhone API key', type: 'secret', group: 'Quo',
    help: 'Reads calls/SMS and sends review texts. Firms can share one key.' },
  { key: 'quo_phone_numbers', label: 'Quo phone lines', type: 'text', group: 'Quo',
    help: 'Comma-separated line names, E.164 numbers, or PN ids. Blank = all lines in this key’s workspace. When firms share a key, list this firm’s lines here.' },
  { key: 'quo_send_from', label: 'SMS send-from line', type: 'text', group: 'Quo',
    help: 'E.164 (+15125005266) or a PN id. Used for review-link texts.' },

  { key: 'email_from', label: 'From address (EMAIL_FROM)', type: 'text', group: 'Email',
    help: 'The address reports are sent from. Optional — falls back to the global EMAIL_FROM.' },
  { key: 'report_email_to', label: 'Default report recipients', type: 'text', group: 'Email',
    help: 'Comma-separated. Used for the daily lead report, and as the fallback for the per-report lists below.' },
  { key: 'missed_calls_email_to', label: 'Missed-call report recipients', type: 'text', group: 'Email',
    help: 'Optional. Falls back to the default recipients.' },
  { key: 'weekly_email_to', label: 'Weekly sentiment recipients', type: 'text', group: 'Email',
    help: 'Optional. Falls back to the default recipients.' },
  { key: 'monthly_email_to', label: 'Monthly newsletter recipients', type: 'text', group: 'Email',
    help: 'Optional. Falls back to the default recipients.' },
  { key: 'stats_email_to', label: 'Morning recipients (prior-day recap)', type: 'text', group: 'Yesterday Call Stats',
    help: 'Comma-separated email addresses (name@domain.com). Names without an address are ignored. Sent in the morning with yesterday’s full day. Blank = skip this send. Does NOT fall back to the default report recipients.' },
  { key: 'stats_morning_time', label: 'Morning send time', type: 'text', group: 'Yesterday Call Stats', placeholder: '7:30 AM',
    help: 'Local time (America/Chicago unless TIMEZONE is set). Blank = 7:30 AM.' },
  { key: 'stats_missed_goal', label: 'Morning / full-day answered-by-user goal (%)', type: 'text', group: 'Yesterday Call Stats', placeholder: '85',
    help: 'Share of incoming calls answered by a person. Green at or above this percent, red below. Blank = 85. (Old missed-count goals like 10 are ignored and treated as 85.)' },
  { key: 'stats_midday_email_to', label: '1:00 PM recipients (today so far)', type: 'text', group: 'Yesterday Call Stats',
    help: 'Comma-separated email addresses (name@domain.com). Names without an address are ignored. Sent at 1:00 PM with midnight–1:00 PM today vs the same hours last week. Blank = skip this send. Separate list from the morning send.' },
  { key: 'stats_midday_time', label: 'Midday send time', type: 'text', group: 'Yesterday Call Stats', placeholder: '1:00 PM',
    help: 'Blank = 1:00 PM. Window is midnight through this clock time.' },
  { key: 'stats_missed_goal_midday', label: '1:00 PM answered-by-user goal (%)', type: 'text', group: 'Yesterday Call Stats', placeholder: 'same as full-day',
    help: 'Goal for the midday (today so far) send. Blank = use the morning / full-day goal.' },
  { key: 'stats_afternoon_email_to', label: '5:00 PM recipients (today so far)', type: 'text', group: 'Yesterday Call Stats',
    help: 'Comma-separated email addresses (name@domain.com). Names without an address are ignored. Sent at 5:00 PM with midnight–5:00 PM today vs the same hours last week. Blank = skip this send. Separate list from the other sends. Overridden by the weekend list when the report is about Saturday or Sunday.' },
  { key: 'stats_weekend_email_to', label: 'Weekend coverage recipients (Sat + Sun)', type: 'text', group: 'Yesterday Call Stats',
    help: 'Used when the email is ABOUT Saturday or Sunday — not when it happens to send on those days. Examples: Sat 1pm/5pm (about Saturday), Sun 7:30am (about Saturday), Mon 7:30am (about Sunday). Friday’s recap still uses the regular morning list even if it sends Saturday. Blank = skip weekend-coverage sends (weekday lists are not used as a fallback).' },
  { key: 'stats_weekend_include_users', label: 'Weekend + Monday only — users in the per-user table', type: 'user_picks', group: 'Yesterday Call Stats',
    help: 'Extra people (e.g. Ximena) shown only when the email is ABOUT Saturday, Sunday, or Monday — weekend sends, Mon midday/afternoon, and Tue morning about Monday. They are left off Tue–Fri weekday tables. Blank = default (Ximena Chavez).' },
  { key: 'stats_afternoon_time', label: 'Afternoon send time', type: 'text', group: 'Yesterday Call Stats', placeholder: '5:00 PM',
    help: 'Blank = 5:00 PM. Window is midnight through this clock time.' },
  { key: 'stats_missed_goal_afternoon', label: '5:00 PM answered-by-user goal (%)', type: 'text', group: 'Yesterday Call Stats', placeholder: 'same as full-day',
    help: 'Goal for the afternoon (today so far) send. Blank = use the morning / full-day goal.' },

  { key: 'stats_exclude_inboxes', label: 'Call stats — inboxes to exclude entirely', type: 'text', group: 'Yesterday Call Stats',
    placeholder: 'Extra Number, SA Law Firm, Trucking Chicas',
    help: 'Comma-separated Quo line names dropped from the report completely — must match the line name exactly. Blank = default (Extra Number, SA Law Firm, Trucking Chicas). Do not put RJL Transfers here if you still want answered-on-transfer credited below.' },
  { key: 'stats_transfer_inboxes', label: 'Call stats — transfer lines (volume excluded)', type: 'text', group: 'Yesterday Call Stats',
    placeholder: 'RJL Transfers',
    help: 'Default: RJL Transfers. These legs stay out of incoming volume / missed KPI (already counted on the line the caller dialed). Who answered on the transfer leg can still count unless the line is also listed under “ignore INCOMING” below. Clear the field and save a single space only if you intentionally want Transfers in volume (not recommended).' },
  { key: 'stats_ignore_incoming_inboxes', label: 'Call stats — ignore INCOMING on these lines', type: 'text', group: 'Yesterday Call Stats',
    placeholder: 'RJL Outbound, RJL Transfers',
    help: 'Default: RJL Outbound, RJL Transfers. Incoming on these lines is left out of volume, missed KPI, and per-user answered. Outbound calls, talk time, and sent messages still count. Use this for auto-forward and internal transfer inboxes.' },
  { key: 'stats_leads_inboxes', label: 'Call stats — Leads + Intake inboxes', type: 'text', group: 'Yesterday Call Stats',
    placeholder: 'Leads, Intake',
    help: 'Comma-separated Quo line names for the extra Incoming Call Outcomes table at the bottom (lead-related lines only). Must match the line name exactly. Blank = Leads, Intake.' },
  { key: 'stats_include_users', label: 'Call stats — users in the per-user table', type: 'user_picks', group: 'Yesterday Call Stats',
    help: 'Check who appears in the Call Stats per-user table. Names come from this firm’s Quo workspace — add or remove people here instead of a code change. None checked = the default team list.' },

  { key: 'intake_grading_email_to', label: 'Intake grading recipients', type: 'text', group: 'Intake Call Grading',
    help: 'Comma-separated email addresses. Nightly 6:00 PM (local) scores of Leads + Intake calls handled by a person. Blank = skip this send. Does NOT fall back to the default report recipients.' },
  { key: 'intake_grading_time', label: 'Intake grading send time', type: 'text', group: 'Intake Call Grading', placeholder: '6:00 PM',
    help: 'Local time (America/Chicago unless TIMEZONE is set). Window is midnight through this clock. Blank = 6:00 PM.' },

  { key: 'slack_bot_token', label: 'Slack bot token', type: 'secret', group: 'Slack',
    help: 'Optional. Falls back to the global token. Set only if this firm posts to a different Slack workspace.' },
  { key: 'slack_channel', label: 'Lead-calls Slack channel', type: 'text', group: 'Slack', placeholder: 'lead-calls' },
  { key: 'review_slack_channel', label: 'Review Slack channel', type: 'text', group: 'Slack', placeholder: 'review-opportunities' },

  { key: 'sheets_id', label: 'Lead pipeline sheet ID', type: 'text', group: 'Google Sheets' },
  { key: 'sheets_range', label: 'Lead pipeline range', type: 'text', group: 'Google Sheets', placeholder: 'blank = first tab, or e.g. Master View!A:ZZ' },
  { key: 'case_roster_id', label: 'Case roster sheet ID', type: 'text', group: 'Google Sheets' },
  { key: 'case_roster_range', label: 'Case roster range', type: 'text', group: 'Google Sheets' },
  { key: 'weekly_sentiment_sheet_id', label: 'Weekly sentiment sheet ID', type: 'text', group: 'Google Sheets' },
  { key: 'weekly_sentiment_range', label: 'Weekly sentiment range', type: 'text', group: 'Google Sheets' },
  { key: 'negative_sentiment_sheet_id', label: 'Negative sentiment sheet ID', type: 'text', group: 'Google Sheets' },
  { key: 'negative_sentiment_range', label: 'Negative sentiment range', type: 'text', group: 'Google Sheets' },
  { key: 'latest_sentiment_sheet_id', label: 'All-latest sentiment sheet ID', type: 'text', group: 'Google Sheets' },
  { key: 'latest_sentiment_range', label: 'All-latest sentiment range', type: 'text', group: 'Google Sheets' },

  { key: 'sheets_name_col', label: 'Lead name column', type: 'text', group: 'Lead sheet columns', placeholder: 'E',
    help: 'Spreadsheet letter of the client-name column in the lead pipeline. Blank = E.' },
  { key: 'sheets_phone_col', label: 'Lead phone column', type: 'text', group: 'Lead sheet columns', placeholder: 'F', help: 'Blank = F.' },
  { key: 'sheets_status_col', label: 'Lead status column', type: 'text', group: 'Lead sheet columns', placeholder: 'K', help: 'Blank = K.' },
  { key: 'sheets_consult_col', label: 'Lead consult column', type: 'text', group: 'Lead sheet columns', placeholder: 'L', help: 'Blank = L.' },
  { key: 'case_roster_case_col', label: 'Roster case# column', type: 'text', group: 'Lead sheet columns', placeholder: 'A', help: 'Blank = A.' },
  { key: 'case_roster_attorney_col', label: 'Roster attorney column', type: 'text', group: 'Lead sheet columns', placeholder: 'C', help: 'Blank = C.' },
  { key: 'case_roster_paralegal_col', label: 'Roster paralegal column', type: 'text', group: 'Lead sheet columns', placeholder: 'E', help: 'Blank = E.' },

  { key: 'review_domain', label: 'Branded review domain', type: 'text', group: 'Review', placeholder: 'reviews.example.com' },
  { key: 'google_review_url', label: 'Google review URL', type: 'text', group: 'Review',
    help: 'Shown on the branded page and used for a direct "Send Google" text.' },
  { key: 'facebook_review_url', label: 'Facebook review URL', type: 'text', group: 'Review', help: 'Optional. Enables the Facebook button/direct send.' },
  { key: 'apple_review_url', label: 'Apple Maps review URL', type: 'text', group: 'Review', help: 'Optional. Enables the Apple button/direct send.' },
  { key: 'yelp_review_url', label: 'Yelp review URL', type: 'text', group: 'Review', help: 'Optional. Enables the Yelp button/direct send.' },
  { key: 'review_sheet_id', label: 'Review store sheet ID', type: 'text', group: 'Review',
    help: 'Only used when Postgres is off; review data is otherwise firm-scoped in the DB.' },
  { key: 'review_opportunities_sheet_id', label: 'Review opportunities sheet ID', type: 'text', group: 'Review' },
];

const EDITABLE_KEYS = FIRM_FIELDS.map((f) => f.key);

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isFirmActive(f) {
  return f && f.active !== false && String(f.active).toLowerCase() !== 'false';
}

/**
 * Build a firm-row patch from a parsed form body. Secrets left blank are omitted
 * (so the COALESCE upsert preserves them); other fields pass through (empty =
 * clear). Booleans are coerced from the hidden-input + checkbox convention.
 */
function parseFirmForm(form) {
  const patch = {};
  for (const f of FIRM_FIELDS) {
    const raw = form[f.key];
    if (BOOL_KEYS.has(f.key)) {
      // Checkbox posts 'true' when checked; a hidden 'false' precedes it.
      const val = Array.isArray(raw) ? raw[raw.length - 1] : raw;
      patch[f.key] = String(val).toLowerCase() === 'true';
      continue;
    }
    if (USER_PICK_KEYS.has(f.key) || f.type === 'user_picks') {
      const vals = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
      patch[f.key] = vals.map((s) => String(s || '').trim()).filter(Boolean).join(',');
      continue;
    }
    const val = (raw == null ? '' : String(raw)).trim();
    if (SECRET_KEYS.has(f.key) && val === '') continue; // keep existing secret
    patch[f.key] = val;
  }
  return patch;
}

const STYLE = `
  :root { --bg:#0A1C40; --ink:#eaf0fb; --muted:#8fa0c4; --accent:#F5218B; --cta:#45C7F0; --card:#132445; --line:#22375f; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    background:linear-gradient(160deg,#0A1C40,#0e2350 60%,#091634); color:var(--ink); min-height:100vh; }
  .wrap { max-width:64rem; margin:0 auto; padding:1.8rem 1.1rem 4rem; }
  h1 { font-size:1.4rem; margin:0 0 .2rem; }
  .nav { margin:0 0 1.4rem; font-size:.9rem; } .nav a { color:var(--cta); text-decoration:none; margin-right:1rem; }
  .msg { padding:.7rem .9rem; border-radius:10px; font-size:.9rem; margin:0 0 1rem; }
  .msg.ok { background:#123a24; color:#8ff0b6; border:1px solid #1e6b3e; }
  .msg.err { background:#3a1c22; color:#f0a8b4; border:1px solid #6b3340; }
  .notice { background:#3a2a12; border:1px solid #6b4e1e; color:#f0d9a8; padding:.7rem .9rem; border-radius:10px; font-size:.9rem; margin:0 0 1rem; }
  table { border-collapse:collapse; width:100%; font-size:.88rem; }
  .tablewrap { overflow-x:auto; border:1px solid var(--line); border-radius:12px; }
  th, td { text-align:left; padding:.6rem .7rem; border-bottom:1px solid var(--line); vertical-align:middle; }
  th { background:#0e2350; color:var(--muted); font-weight:600; font-size:.74rem; text-transform:uppercase; letter-spacing:.03em; }
  .pill { font-size:.7rem; padding:.15rem .5rem; border-radius:20px; }
  .pill.on { background:#123a24; color:#8ff0b6; } .pill.off { background:#3a1c22; color:#f0a8b4; }
  .yes { color:#8ff0b6; } .no { color:#6d7ea6; }
  a.btn, button.btn { display:inline-block; background:var(--cta); color:#062033; border:none; border-radius:7px;
    padding:.4rem .8rem; font-weight:650; cursor:pointer; font-size:.82rem; text-decoration:none; }
  a.btn.ghost, button.btn.ghost { background:transparent; color:var(--cta); border:1px solid var(--line); }
  button.btn.danger { background:transparent; color:#f0a8b4; border:1px solid #6b3340; }
  .topbar { display:flex; align-items:center; justify-content:space-between; margin:0 0 1.2rem; gap:1rem; flex-wrap:wrap; }
  fieldset { border:1px solid var(--line); border-radius:12px; margin:0 0 1.2rem; padding:.5rem 1rem 1rem; background:var(--card); }
  legend { padding:0 .5rem; color:var(--cta); font-weight:650; font-size:.9rem; }
  .field { margin:.7rem 0; } .field label { display:block; font-size:.82rem; margin-bottom:.25rem; color:#cdd8ef; }
  .field input[type=text], .field input[type=password] { width:100%; padding:.5rem .7rem; border-radius:8px;
    border:1px solid var(--line); background:#0e2350; color:var(--ink); font:inherit; }
  .field .help { color:#6d7ea6; font-size:.74rem; margin-top:.25rem; }
  .field.bool label { display:inline-flex; align-items:center; gap:.5rem; cursor:pointer; }
  .userpicks { display:grid; grid-template-columns:repeat(auto-fill,minmax(14rem,1fr)); gap:.35rem .8rem; margin:.45rem 0 .2rem; }
  .userpicks label { display:flex; align-items:center; gap:.45rem; font-size:.84rem; color:#cdd8ef; cursor:pointer; }
  .userpicks input { accent-color:#45C7F0; }
  .userpicks-toolbar { display:flex; gap:.5rem; margin:.35rem 0 .15rem; }
  .actions { display:flex; gap:.7rem; align-items:center; position:sticky; bottom:0; background:#0b1c3ecc;
    backdrop-filter:blur(4px); padding:.8rem 0; border-top:1px solid var(--line); }
  .rowacts { display:flex; gap:.4rem; flex-wrap:wrap; }
  code { background:#0e2350; padding:.05rem .35rem; border-radius:5px; }
`;

function page(title, inner) {
  return `<!DOCTYPE html>
<html lang="en"><head>
  <meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
  <meta name="robots" content="noindex"/><title>${esc(title)}</title>
  <style>${STYLE}</style>
</head><body><div class="wrap">${inner}</div></body></html>`;
}

function renderFirmsListPage(firms, opts = {}) {
  const { email, message, isError, dbEnabled } = opts;
  const rows = (firms || []).map((f) => {
    const active = isFirmActive(f);
    const has = (k) => (f[k] && String(f[k]).trim() ? '<span class="yes">✓</span>' : '<span class="no">—</span>');
    return `<tr>
      <td><strong>${esc(f.firm_name || f.id)}</strong><br><code>${esc(f.id)}</code></td>
      <td><span class="pill ${active ? 'on' : 'off'}">${active ? 'active' : 'off'}</span></td>
      <td>${has('quo_api_key')}</td>
      <td>${esc(f.quo_phone_numbers || '—')}</td>
      <td>${esc(f.report_email_to || '—')}</td>
      <td>${esc(f.review_slack_channel || '—')}</td>
      <td class="rowacts">
        <a class="btn ghost" href="/review/firms/edit?id=${encodeURIComponent(f.id)}">Edit</a>
        <button class="btn ghost" data-run="daily" data-firm="${esc(f.id)}">Run daily</button>
        <button class="btn ghost" data-run="review" data-firm="${esc(f.id)}">Run review</button>
        <button class="btn danger" data-del="${esc(f.id)}" data-name="${esc(f.firm_name || f.id)}">Delete</button>
      </td>
    </tr>`;
  }).join('');

  const dbWarn = dbEnabled ? '' :
    `<p class="notice">Managing firms requires a Postgres database (<code>DATABASE_URL</code>). Without it, the jobs still run once from the environment variables (single firm).</p>`;
  const msg = message ? `<p class="msg ${isError ? 'err' : 'ok'}">${esc(message)}</p>` : '';

  return page('Firms', `
    <h1>Firms</h1>
    <div class="nav"><a href="/">Manual triggers</a><a href="/review/analytics">Analytics</a><a href="/review/edit">Review page</a><a href="/faq">FAQ</a></div>
    ${msg}${dbWarn}
    <div class="topbar">
      <div class="muted">${esc((firms || []).length)} firm(s)${email ? ` · signed in as ${esc(email)}` : ''}</div>
      <a class="btn" href="/review/firms/edit?id=new">+ Add firm</a>
    </div>
    <div class="tablewrap"><table>
      <thead><tr><th>Firm</th><th>Status</th><th>Quo key</th><th>Phone lines</th><th>Report email</th><th>Review channel</th><th>Actions</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="7" style="text-align:center;padding:1.4rem;color:#6d7ea6">No firms yet — add one.</td></tr>'}</tbody>
    </table></div>
    <script>
      document.querySelectorAll('button[data-del]').forEach(function (b) {
        b.addEventListener('click', async function () {
          if (!confirm('Delete firm "' + b.getAttribute('data-name') + '"? Its stored config is removed. This cannot be undone.')) return;
          b.disabled = true;
          var body = new URLSearchParams({ id: b.getAttribute('data-del') });
          var r = await fetch('/review/firms/delete', { method:'POST', credentials:'same-origin',
            headers:{'Content-Type':'application/x-www-form-urlencoded'}, body: body.toString() });
          if (r.ok) { location.reload(); } else { var j = await r.json().catch(function(){return {};}); alert(j.error || 'Delete failed'); b.disabled = false; }
        });
      });
      document.querySelectorAll('button[data-run]').forEach(function (b) {
        b.addEventListener('click', async function () {
          var job = b.getAttribute('data-run'); var firmId = b.getAttribute('data-firm');
          if (!confirm('Run the ' + job + ' job now for this firm?')) return;
          b.disabled = true; var t = b.textContent; b.textContent = 'Starting…';
          var r = await fetch('/api/trigger', { method:'POST', credentials:'same-origin',
            headers:{'Content-Type':'application/json'}, body: JSON.stringify({ job: job, options: { firmId: firmId } }) });
          var j = await r.json().catch(function(){return {};});
          if (r.ok) { b.textContent = 'Started ✓'; setTimeout(function(){ b.textContent = t; b.disabled = false; }, 3000); }
          else { alert(j.error || 'Failed'); b.textContent = t; b.disabled = false; }
        });
      });
    </script>
  `);
}

function renderUserPicksField(f, value, extras = {}) {
  const help = f.help ? `<div class="help">${esc(f.help)}</div>` : '';
  const workspace = extras.workspaceUsers || [];
  const err = extras.usersError || '';
  if (!workspace.length) {
    const note = err
      ? `Could not load Quo users (${esc(err)}). Enter comma-separated names, or add a Quo API key and reopen.`
      : 'Add a Quo API key and reopen this page to pick people from the workspace. You can also type comma-separated names.';
    return `<div class="field">
      <label>${esc(f.label)}</label>
      <input type="text" name="${f.key}" value="${esc(value)}" placeholder="Name One, Name Two"/>
      <div class="help">${note}</div>${help}
    </div>`;
  }
  const saved = firmStore.parseList(value);
  const selected = new Set(saved.map((s) => s.toLowerCase()));
  const defaults = new Set(firmStore.parseList(firmStore.DEFAULT_STATS_INCLUDE_USERS).map((s) => s.toLowerCase()));
  const useDefaults = selected.size === 0;
  const isChecked = (name) => (useDefaults ? defaults : selected).has(String(name).toLowerCase());
  const extra = saved.filter((n) => !workspace.some((w) => w.toLowerCase() === n.toLowerCase()));
  const names = [...extra, ...workspace];
  const boxes = names.map((name) => {
    const checked = isChecked(name) ? ' checked' : '';
    const missing = extra.some((e) => e.toLowerCase() === name.toLowerCase())
      ? ' <span class="help" style="margin:0">(saved, not in Quo)</span>'
      : '';
    return `<label><input type="checkbox" name="${f.key}" value="${esc(name)}"${checked}/> ${esc(name)}${missing}</label>`;
  }).join('');
  return `<div class="field" data-userpicks>
    <label>${esc(f.label)}</label>
    <div class="userpicks-toolbar">
      <button type="button" class="btn ghost" data-picks="all">Select all</button>
      <button type="button" class="btn ghost" data-picks="none">Clear</button>
    </div>
    <div class="userpicks">${boxes}</div>${help}
  </div>`;
}

function renderFirmField(f, value, extras) {
  if (f.type === 'user_picks') return renderUserPicksField(f, value, extras);
  const help = f.help ? `<div class="help">${esc(f.help)}</div>` : '';
  if (f.type === 'bool') {
    const checked = value ? ' checked' : '';
    return `<div class="field bool">
      <input type="hidden" name="${f.key}" value="false"/>
      <label><input type="checkbox" name="${f.key}" value="true"${checked}/> ${esc(f.label)}</label>${help}
    </div>`;
  }
  if (f.type === 'secret') {
    const isSet = value && String(value).trim();
    const ph = isSet ? '•••••••• (set — leave blank to keep)' : (f.placeholder || '');
    return `<div class="field">
      <label>${esc(f.label)}</label>
      <input type="password" name="${f.key}" autocomplete="new-password" placeholder="${esc(ph)}"/>${help}
    </div>`;
  }
  // The branded review domain gets a "Check" button that verifies it points here.
  if (f.key === 'review_domain') {
    return `<div class="field">
      <label>${esc(f.label)}</label>
      <div style="display:flex;gap:.5rem;align-items:center">
        <input type="text" id="review_domain" name="${f.key}" value="${esc(value)}" placeholder="${esc(f.placeholder || '')}" style="flex:1"/>
        <button type="button" class="btn ghost" id="check-domain">Check</button>
      </div>
      <div id="domain-status" class="help"></div>${help}
    </div>`;
  }
  return `<div class="field">
    <label>${esc(f.label)}</label>
    <input type="text" name="${f.key}" value="${esc(value)}" placeholder="${esc(f.placeholder || '')}"/>${help}
  </div>`;
}

function renderFirmEditorPage(firm, opts = {}) {
  const { email, message, isError, workspaceUsers, usersError } = opts;
  const extras = { workspaceUsers, usersError };
  const isNew = !firm || !firm.id;
  const groups = [];
  for (const f of FIRM_FIELDS) if (!groups.includes(f.group)) groups.push(f.group);

  const fieldsets = groups.map((g) => {
    const inner = FIRM_FIELDS.filter((f) => f.group === g)
      .map((f) => {
        // Secrets never echo their value; they only show the "is set" state.
        const raw = firm ? firm[f.key] : (f.key === 'active' ? true : '');
        const value = SECRET_KEYS.has(f.key) ? raw : (raw == null ? (f.key === 'active' && isNew ? true : '') : raw);
        return renderFirmField(f, value, extras);
      }).join('');
    return `<fieldset><legend>${esc(g)}</legend>${inner}</fieldset>`;
  }).join('');

  const msg = message ? `<p class="msg ${isError ? 'err' : 'ok'}">${esc(message)}</p>` : '';
  const title = isNew ? 'Add firm' : `Edit ${firm.firm_name || firm.id}`;

  return page(title, `
    <h1>${esc(title)}</h1>
    <div class="nav"><a href="/review/firms">← Firms</a>${email ? `<span class="muted">${esc(email)}</span>` : ''}</div>
    ${msg}
    <form method="POST" action="/review/firms/save">
      ${isNew ? '' : `<input type="hidden" name="id" value="${esc(firm.id)}"/>`}
      ${fieldsets}
      <div class="actions">
        <button class="btn" type="submit">${isNew ? 'Create firm' : 'Save changes'}</button>
        <a class="btn ghost" href="/review/firms">Cancel</a>
      </div>
    </form>
    <script>
      (function () {
        document.querySelectorAll('[data-userpicks]').forEach(function (wrap) {
          wrap.querySelectorAll('button[data-picks]').forEach(function (b) {
            b.addEventListener('click', function () {
              var on = b.getAttribute('data-picks') === 'all';
              wrap.querySelectorAll('input[type=checkbox]').forEach(function (c) { c.checked = on; });
            });
          });
        });
        var btn = document.getElementById('check-domain');
        if (!btn) return;
        var firmId = ${JSON.stringify((firm && firm.id) || '')};
        btn.addEventListener('click', async function () {
          var input = document.getElementById('review_domain');
          var status = document.getElementById('domain-status');
          var domain = (input.value || '').trim();
          if (!domain) { status.style.color = '#f0a8b4'; status.textContent = 'Enter a branded review domain first.'; return; }
          btn.disabled = true; status.style.color = '#8fa0c4'; status.textContent = 'Checking ' + domain + ' …';
          try {
            var body = new URLSearchParams({ domain: domain, id: firmId });
            var r = await fetch('/review/firms/check-domain', { method:'POST', credentials:'same-origin',
              headers:{'Content-Type':'application/x-www-form-urlencoded'}, body: body.toString() });
            var j = await r.json().catch(function(){return {};});
            if (!j.reachable) { status.style.color = '#f0a8b4'; status.textContent = '✗ Not reachable (' + (j.error || 'no response') + '). Point the domain’s DNS/target at this app.'; }
            else if (!j.ok) { status.style.color = '#f0a8b4'; status.textContent = '✗ ' + (j.note || 'Reached a server, but not this review app.'); }
            else if (j.matches) { status.style.color = '#8ff0b6'; status.textContent = '✓ Working — resolves to this firm (' + (j.resolvedFirmName || j.resolvedFirmId) + ').'; }
            else { status.style.color = '#f0d9a8'; status.textContent = '⚠ Reachable, but resolves to “' + (j.resolvedFirmName || j.resolvedFirmId || 'the default firm') + '”. Save this domain on this firm, then re-check.'; }
          } catch (e) { status.style.color = '#f0a8b4'; status.textContent = 'Check failed: ' + e.message; }
          btn.disabled = false;
        });
      })();
    </script>
  `);
}

module.exports = {
  FIRM_FIELDS,
  EDITABLE_KEYS,
  parseFirmForm,
  renderFirmsListPage,
  renderFirmEditorPage,
};
