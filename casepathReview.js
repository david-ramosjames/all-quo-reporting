const firmStore = require('./firmStore');
const reviewRequests = require('./reviewRequests');
const quoSend = require('./quoSend');
const { resolveClientLanguage, languageToStore, languageBadge } = require('./reviewLanguage');
const { postSlackMessage } = require('./slack');

/**
 * CasePath 5★ → same Slack approve-to-send flow as Review Intelligence.
 * Never texts the client from here; staff still taps Send / reacts ✅.
 */

function reviewPublicBase(firm) {
  const dom = firm && firm.review_domain ? String(firm.review_domain).trim() : '';
  if (dom) return `https://${dom.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
  const env = (process.env.REVIEW_PUBLIC_BASE_URL || '').trim();
  return env ? env.replace(/\/+$/, '') : '';
}

function secretMatches(header) {
  const expected = (process.env.CASEPATH_TOKEN_SECRET || process.env.CASEPATH_REVIEW_SECRET || '').trim();
  const given = String(header || '')
    .replace(/^Bearer\s+/i, '')
    .trim();
  if (!expected || !given || expected.length !== given.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expected.length; i++) mismatch |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return mismatch === 0;
}

function buildActionButtons(token, platforms, canApprove) {
  if (!canApprove || !token) return null;
  const btn = (label, dest, style) => ({
    type: 'button',
    action_id: `review_dest:${dest}`,
    text: { type: 'plain_text', text: label, emoji: true },
    value: JSON.stringify({ t: token, d: dest }),
    ...(style ? { style } : {}),
  });
  const elements = [btn('Send branded page', 'branded', 'primary')];
  for (const p of platforms) elements.push(btn(`Send ${p.label}`, p.key));
  elements.push(btn('Do not send', 'cancel', 'danger'));
  return { type: 'actions', elements };
}

function recentlyQueued(requests, caseNumber, phone) {
  const caseKey = String(caseNumber || '').trim();
  const phoneKey = quoSend.toE164(phone);
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  return requests.find((r) => {
    if (!r) return false;
    if (['cancelled', 'sent'].includes(String(r.status || ''))) return false;
    if (r.sent_at) return false;
    const created = Date.parse(r.created_at || '') || 0;
    if (created && created < cutoff) return false;
    if (caseKey && String(r.case_id || '').trim() === caseKey) return true;
    if (phoneKey && quoSend.toE164(r.client_phone) === phoneKey) return true;
    return false;
  });
}

/**
 * @param {{ caseNumber: string, clientName?: string, clientPhone?: string, pagePath?: string, pageLabel?: string, stars?: number, language?: string }} input
 *   language is an optional hint; the client's primary language in Case Tracker takes priority.
 */
async function queueCasePathFiveStarReview(input = {}) {
  const caseNumber = String(input.caseNumber || '').trim();
  const clientName = String(input.clientName || '').trim() || `Case ${caseNumber}`;
  const clientPhone = String(input.clientPhone || '').trim();
  const pageLabel = String(input.pageLabel || input.pagePath || 'CasePath').trim();
  const stars = Number(input.stars) || 5;

  if (!caseNumber) return { ok: false, error: 'case_number_required' };
  if (!reviewRequests.isConfigured()) return { ok: false, error: 'review_store_not_configured' };

  const firm = await firmStore.getDefaultFirm();
  const fctx = firmStore.reportConfigForFirm(firm);
  const existing = recentlyQueued(await reviewRequests.listRequests(), caseNumber, clientPhone);
  if (existing) {
    return {
      ok: true,
      skipped: true,
      reason: 'already_queued',
      requestId: existing.id,
      token: existing.token,
      link: existing.token ? `${reviewPublicBase(firm)}/r/${existing.token}` : '',
    };
  }

  // Review text + page go out in the client's primary language.
  const langResult = await resolveClientLanguage({ caseNumber, hint: input.language });

  const rr = await reviewRequests.createReviewRequest({
    firmId: fctx.id,
    caseId: caseNumber,
    clientName,
    clientFirstName: clientName.split(/\s+/)[0] || '',
    clientPhone,
    source: 'casepath_five_star',
    language: languageToStore(langResult),
  });
  if (!rr?.token) return { ok: false, error: 'mint_failed' };

  const publicBase = reviewPublicBase(firm);
  const reviewLink = publicBase ? `${publicBase}/r/${rr.token}` : `/r/${rr.token}`;
  const canApprove = quoSend.isConfigured({ apiKey: fctx.quoApiKey, from: fctx.quoSendFrom }) && Boolean(clientPhone);
  const reviewCfg = firmStore.landingConfigForFirm(firm);
  const platforms = [
    { key: 'google', label: 'Google', urlKey: 'googleReviewUrl' },
    { key: 'facebook', label: 'Facebook', urlKey: 'facebookReviewUrl' },
    { key: 'apple', label: 'Apple', urlKey: 'appleReviewUrl' },
    { key: 'yelp', label: 'Yelp', urlKey: 'yelpReviewUrl' },
  ].filter((p) => /^https?:\/\//i.test(String(reviewCfg[p.urlKey] || '').trim()));

  const approveLine = canApprove
    ? `\n_React :white_check_mark: · reply *send branded* / *send google* (or *approve*) · or use the buttons — texts ${clientPhone}._`
    : clientPhone
      ? '\n_Quo send is not configured — send the link manually._'
      : '\n_No client phone on file — send the link manually._';

  const text =
    `*CasePath 5★ → review ask*\n` +
    `*${clientName}*  ·  Case *${caseNumber}*  ·  ⭐ CasePath${languageBadge(langResult.language) ? `  ·  ${languageBadge(langResult.language)}` : ''}\n` +
    `Score: *100/100*   ·   Confidence: 🟢 *High*\n` +
    `*Why they were selected:*\n` +
    `• Left a ${stars}/5 CasePath rating${pageLabel ? ` on “${pageLabel}”` : ''}.\n` +
    `• Tracking tied this visit to case #${caseNumber}.` +
    `\n*Review link:* ${reviewLink}` +
    approveLine;

  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text } }];
  const actions = buildActionButtons(rr.token, platforms, canApprove);
  if (actions) blocks.push(actions);

  const slackToken = fctx.slackBotToken;
  const channel = fctx.reviewSlackChannel;
  if (!slackToken) {
    return { ok: true, requestId: rr.id, token: rr.token, link: reviewLink, slack: false, reason: 'slack_not_configured' };
  }

  const posted = await postSlackMessage({
    token: slackToken,
    channel,
    text: `CasePath 5★ — ${clientName} (case ${caseNumber})`,
    blocks,
  });
  if (posted?.ts) {
    await reviewRequests.setSlackMessage(rr.id, posted.channel || channel, posted.ts);
  }

  return {
    ok: true,
    requestId: rr.id,
    token: rr.token,
    link: reviewLink,
    slack: Boolean(posted?.ts),
    channel: posted?.channel || channel,
  };
}

module.exports = {
  secretMatches,
  queueCasePathFiveStarReview,
};
