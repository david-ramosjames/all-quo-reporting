const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Settings } = require('luxon');
const { google } = require('googleapis');

// Exercise the actual report builder in an isolated test process. No external I/O.
Object.assign(process.env, {
  TIMEZONE: 'America/Chicago', EMAIL_FROM: 'sender@example.test',
  GOOGLE_CLIENT_ID: 'test', GOOGLE_CLIENT_SECRET: 'test', GOOGLE_REFRESH_TOKEN: 'test',
  QUO_ROUTER_URL: 'https://router.invalid', QUO_ROUTER_FIRM_ID: 'ramosjames',
  QUO_ROUTER_REPORT_TOKEN: 'test', CASE_TRACKER_SUPABASE_URL: 'https://tracker.invalid',
  CASE_TRACKER_SUPABASE_SECRET_KEY: 'test',
});
Settings.now = () => Date.parse('2026-12-14T13:30:00Z'); // Monday morning, reporting Sunday
const calls = require('../fetch_calls');
const firms = require('../firmStore');
require('../pgStore').isEnabled = () => false;
calls.fetchContactMap = async () => new Map();
calls.fetchDailyCallStats = async ({ createdAfter }) => {
  const priorWeek = createdAfter.startsWith('2026-12-06');
  const ids = priorWeek ? Array(8).fill('a') : ['a', 'seat', 'excluded'];
  return {
    userMap: { a: 'Staff A', seat: 'Staff A', excluded: 'Staff B' },
    includedLines: ['Main'],
    calls: ids.map(answeredBy => ({ direction: 'incoming', status: 'answered', answeredBy, lineName: 'Main' })),
    messages: [{ userId: 'seat', direction: 'outgoing', body: 'private' }],
  };
};
const { runDailyCallStatsReport } = require('../report');

function setup(t, { firm = 'ramos-james', noRecipients, noAvailability, sendFailed, statuses = [] } = {}) {
  const events = [];
  const writes = [];
  const errors = [];
  const ctx = firms.reportConfigForFirm({ id: firm });
  ctx.statsIncludeUsers = ['Staff A'];
  ctx.statsWeekendIncludeUsers = [];
  t.mock.method(firms, 'reportConfigForFirm', () => ctx);
  t.mock.method(firms, 'callStatsEffectiveRecipients', () => noRecipients ? [] : ['staff@example.test']);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', message => errors.push(message));
  t.mock.method(google, 'gmail', () => ({ users: { messages: { send: async () => {
    events.push('send');
    if (sendFailed) throw new Error('Delivery failed');
  } } } }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'router.invalid') {
      if (noAvailability) return new Response(null, { status: 503 });
      return Response.json({
        firmId: 'ramosjames', events: [{ id: 'private' }],
        byUser: [{ name: 'Staff A', slackUserId: 'S1', count: 6, onDuty: true }],
      });
    }
    events.push('write');
    writes.push({ url, ...options });
    return new Response(null, { status: statuses.shift() ?? 201 });
  });
  return { events, writes, errors };
}

test('uses Sunday’s filtered, merged email totals and the same daily key on a resend', async t => {
  const { events, writes } = setup(t);
  await runDailyCallStatsReport({ slot: 'morning', scheduled: true });
  await runDailyCallStatsReport({ slot: 'morning' });
  assert.deepEqual(events, ['send', 'write', 'send', 'write']);
  for (const write of writes) {
    assert.equal(write.url, 'https://tracker.invalid/rest/v1/trophy_quo_daily_reports?on_conflict=firm_id,report_day');
    assert.equal(write.method, 'POST');
    assert.equal(write.headers.Prefer, 'resolution=merge-duplicates,return=minimal');
    const { reported_at, ...report } = JSON.parse(write.body);
    assert.ok(Number.isFinite(Date.parse(reported_at)));
    assert.deepEqual(report, {
      firm_id: 'ramosjames', report_day: '2026-12-13', report_window: 'prior_day',
      availability_complete: true,
      staff: [{ name: 'Staff A', slackUserId: 'S1', answered: 2, messages: 1, availableMissed: 6, onDuty: true }],
    });
  }
});

test('skips partial windows and reports belonging to other firms', async t => {
  const { events } = setup(t);
  await runDailyCallStatsReport({ slot: 'midday' });
  await runDailyCallStatsReport({ slot: 'afternoon' });
  firms.reportConfigForFirm().id = 'other-firm';
  await runDailyCallStatsReport({ slot: 'morning' });
  assert.deepEqual(events, ['send', 'send', 'send']);
});

test('skips reports printed without a send', async t => {
  const { events } = setup(t, { noRecipients: true });
  await runDailyCallStatsReport({ slot: 'morning' });
  assert.deepEqual(events, []);
});

test('does not save a report when Gmail fails', async t => {
  const { events } = setup(t, { sendFailed: true });
  await assert.rejects(runDailyCallStatsReport({ slot: 'morning' }), /Delivery failed/);
  assert.deepEqual(events, ['send']);
});

test('keeps calls and texts but leaves missing availability unknown', async t => {
  const { writes } = setup(t, { noAvailability: true });
  await runDailyCallStatsReport({ slot: 'morning' });
  const report = JSON.parse(writes[0].body);
  assert.equal(report.availability_complete, false);
  assert.equal(report.staff[0].availableMissed, null);
  assert.equal(report.staff[0].answered, 2);
  assert.equal(report.staff[0].messages, 1);
});

test('retries the same write after a transient error without resending', async t => {
  const { events, writes, errors } = setup(t, { statuses: [503, 201] });
  await runDailyCallStatsReport({ slot: 'morning' });
  assert.deepEqual(events, ['send', 'write', 'write']);
  assert.equal(writes[0].body, writes[1].body);
  assert.deepEqual(errors, []);
});

test('a rejected write is logged without failing a successful email', async t => {
  const { events, errors } = setup(t, { statuses: [403] });
  await runDailyCallStatsReport({ slot: 'morning' });
  assert.deepEqual(events, ['send', 'write']);
  assert.match(errors.at(-1), /2026-12-13.*403/);
});
